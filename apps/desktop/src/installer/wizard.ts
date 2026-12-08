/**
 * The Smart Installer window (NxGen.exe --smart-installer): one BrowserWindow with the wizard screens,
 * and the typed IPC behind window.installer. Every real action happens here in the main process; the
 * screens only render. Phase 1: screens 1–8 (read-only checks); installing itself is phase 2.
 */
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { spawn } from 'child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import * as path from 'path';
import { loadShellTrustedKeys } from '../license-check';
import { machineDirectory, programDataDirectory } from '../service';
import { runInstall } from './engine';
import { evidenceDir, exportEvidence, installationReportHtml, writeEvidence } from './evidence';
import { Installation } from './install-ops';
import { MANIFEST_FILE, parseManifest, withoutAsar } from './manifest';
import { runScan } from './checks';
import { checkLocations, defaultLocations, lockedLocations } from './locations';
import { verifyPackage } from './package-verify';
import { buildPlan } from './plan';
import { BUILD_NUMBER, newInstallationId, PRODUCT_NAME, PRODUCT_VERSION, PUBLISHER } from './product';
import { createRealHost } from './real-host';
import type { EvidencePackage, InstallationPlan, InstallationVerificationReport, InstallerChoices, InstallerContext, InstallProgress, LocationReport, Locations, PackageVerification, ScanProgress, ScanResult } from './types';

/** Without a package to install from (development, macOS) the wizard stops after the plan (screen 8). */
const PREVIEW_STEPS = 8;
const ALL_STEPS = 12;
/** What a fresh installation needs on disk when the package cannot be measured (development). */
const PAYLOAD_ESTIMATE = 650 * 1024 ** 2;

export const SMART_INSTALLER_FLAG = '--smart-installer';

function folderSize(dir: string): number {
  let total = 0;
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const full = path.join(d, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else total += st.size;
    }
  };
  try {
    walk(dir);
  } catch {
    return PAYLOAD_ESTIMATE;
  }
  return total || PAYLOAD_ESTIMATE;
}

export function openSmartInstaller(options: { configDir: string; localBuild: boolean; uiDir: string; preload: string; setupFile?: string | null }): BrowserWindow {
  const setupFile = options.setupFile ?? null;
  const packaged = app.isPackaged;
  const packageDir = packaged ? path.dirname(process.resourcesPath) : null;
  const machineDir = machineDirectory(app.getPath('userData'));
  // install.json is always in C:\ProgramData\NxGen, wherever the data folder is put.
  const programDataDir = process.platform === 'win32' ? programDataDirectory() : machineDir;
  const canInstall = !!packageDir && process.platform === 'win32';
  // The setup stub's own variables must not reach the NxGen this installer starts.
  for (const name of Object.keys(process.env)) if (name.startsWith('PORTABLE_EXECUTABLE_')) delete process.env[name];
  let installation: Installation | null = null;
  let installing = false;
  let lastChoices: InstallerChoices | null = null;
  let lastScan: ScanResult | null = null;
  let lastProgress: InstallProgress | null = null;
  let lastVerification: InstallationVerificationReport | null = null;
  let lastEvidence: EvidencePackage | null = null;
  const host = createRealHost({
    packageDir,
    machineDir,
    moduleDirs: packaged ? [path.join(process.resourcesPath, 'server')] : [path.resolve(__dirname, '..', '..', '..', '..')],
  });
  const trustedKeys = loadShellTrustedKeys(options.configDir, packaged && !options.localBuild);
  const installationId = newInstallationId();
  const asarOff = process as NodeJS.Process & { noAsar?: boolean };
  asarOff.noAsar = true; // sizes of the files as they are on disk (app.asar is one file)
  const payloadBytes = packageDir ? folderSize(packageDir) : PAYLOAD_ESTIMATE;
  asarOff.noAsar = false;
  let context: Promise<InstallerContext> | null = null;

  const getContext = () => {
    if (!context)
      context = (async (): Promise<InstallerContext> => {
        const existing = await host.existingNxGen();
        const defaults = defaultLocations(process.platform, process.env, homedir());
        // Records left by an earlier installation are reused where they are.
        if (existing?.dataOnly && existing.dataDir) Object.assign(defaults, { data: existing.dataDir, backup: path.join(existing.dataDir, 'backups') });
        return {
          productName: PRODUCT_NAME,
          version: PRODUCT_VERSION,
          buildNumber: BUILD_NUMBER,
          publisher: PUBLISHER,
          installationId,
          platform: process.platform,
          packageDir,
          payloadBytes,
          defaults,
          existing,
          availableSteps: canInstall ? ALL_STEPS : PREVIEW_STEPS,
        };
      })();
    return context;
  };

  const win = new BrowserWindow({
    width: 1040,
    height: 700,
    minWidth: 900,
    minHeight: 620,
    show: false,
    title: 'NxGen Smart Installer',
    frame: process.platform !== 'win32',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    backgroundColor: '#f3f6fb',
    webPreferences: { preload: options.preload, contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.setMenuBarVisibility(false);

  const h = <T>(name: string, fn: (...args: never[]) => Promise<T> | T) =>
    ipcMain.handle(`installer:${name}`, (_e, ...args) => fn(...(args as never[])));
  h('getContext', getContext);
  h('verifyPackage', (): Promise<PackageVerification> => withoutAsar(() => verifyPackage({ packageDir, setupFile: setupFile ?? (packaged ? process.execPath : null), trustedKeys, localBuild: options.localBuild })));
  h('checkLocations', async (locations: Locations): Promise<LocationReport> => {
    const ctx = await getContext();
    return checkLocations(host, locations, ctx.payloadBytes, 'NEW', ctx.existing);
  });
  h('lockedLocations', async (type: InstallerChoices['installationType']) => {
    const ctx = await getContext();
    return lockedLocations(ctx.defaults, type, ctx.existing);
  });
  h('browseFolder', async (current: string, title: string) => {
    const r = await dialog.showOpenDialog(win, { title, defaultPath: existsSync(current) ? current : undefined, properties: ['openDirectory', 'createDirectory', 'promptToCreate'] });
    return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
  });
  h('scan', async (choices: InstallerChoices): Promise<ScanResult> => {
    const ctx = await getContext();
    const locations = await checkLocations(host, choices.locations, ctx.payloadBytes, choices.installationType, ctx.existing);
    const scan = await runScan(host, choices, locations, (p: ScanProgress) => {
      if (!win.isDestroyed()) win.webContents.send('installer:scanProgress', p);
    });
    if (smokeShot) for (const r of scan.results) console.log(`[installer-scan] ${r.status.padEnd(7)} ${r.label}: ${r.value}${r.detail ? ` — ${r.detail}` : ''}`);
    return scan;
  });
  h('exportReadiness', async (scan: ScanResult, choices: InstallerChoices): Promise<string | null> => {
    const ctx = await getContext();
    const r = await dialog.showSaveDialog(win, { title: 'Save the System Readiness Report', defaultPath: path.join(app.getPath('documents'), `NxGen-System-Readiness-${ctx.installationId}.json`), filters: [{ name: 'JSON report', extensions: ['json'] }] });
    if (r.canceled || !r.filePath) return null;
    mkdirSync(path.dirname(r.filePath), { recursive: true });
    const report = {
      report: 'NxGen System Readiness Report',
      installationId: ctx.installationId,
      product: ctx.productName,
      version: ctx.version,
      buildNumber: ctx.buildNumber,
      generatedAt: new Date().toISOString(),
      computer: require('os').hostname(),
      choices,
      readiness: scan.readiness,
      blocking: scan.blocking,
      warnings: scan.warnings,
      checks: scan.results,
      prerequisites: scan.prerequisites,
    };
    writeFileSync(r.filePath, `${JSON.stringify(report, null, 2)}\n`);
    return r.filePath;
  });
  h('plan', async (choices: InstallerChoices, scan: ScanResult): Promise<InstallationPlan> => buildPlan(choices, scan, migrationCount(packaged)));
  h('install', async (choices: InstallerChoices, scan: ScanResult): Promise<InstallProgress> => {
    const ctx = await getContext();
    if (!canInstall || !packageDir) throw new Error('This build of the Smart Installer has no package to install from.');
    const installed = !!ctx.existing && !ctx.existing.dataOnly;
    if (choices.installationType === 'REPAIR') throw new Error('Repair is not in this build yet.');
    if (choices.installationType === 'UPGRADE' && !installed) throw new Error('There is no NxGen on this computer to upgrade.');
    if (choices.installationType === 'NEW' && installed) throw new Error('NxGen is already installed on this computer: choose Upgrade.');
    if (scan.readiness === 'BLOCKED') throw new Error('The system scan found blocking issues.');
    if (installing) throw new Error('The installation is already running.');
    installing = true;
    lastChoices = choices;
    lastScan = scan;
    lastVerification = null;
    lastEvidence = null;
    installation = new Installation({
      packageDir,
      locations: choices.locations,
      existing: choices.installationType === 'UPGRADE' ? ctx.existing : null,
      programDataDir,
      installationId,
      buildNumber: BUILD_NUMBER,
      localBuild: options.localBuild,
      licensePortalUrl: process.env.NXGEN_BUILD_PORTAL_URL || undefined,
      trustedKeys,
      writeShortcut: (file, target, description) => shell.writeShortcutLink(file, 'create', { target, cwd: path.dirname(target), description, appUserModelId: 'com.aican.nxgen' }),
    });
    try {
      lastProgress = await runInstall(installation, choices, scan, (p) => {
        if (!win.isDestroyed()) win.webContents.send('installer:installProgress', p);
      });
      return lastProgress;
    } finally {
      installing = false;
    }
  });
  h('verifyInstallation', async (): Promise<InstallationVerificationReport> => {
    if (!installation || lastProgress?.state !== 'DONE') throw new Error('Nothing has been installed yet.');
    lastVerification = await installation.verify();
    return lastVerification;
  });
  h('generateEvidence', async (): Promise<EvidencePackage> => {
    const ctx = await getContext();
    if (!installation || !lastChoices || !lastScan || !lastProgress || !lastVerification) throw new Error('The installation has not been verified yet.');
    let components: { path: string; size: number; sha256: string }[] | null = null;
    try {
      components = parseManifest(readFileSync(path.join(lastChoices.locations.application, MANIFEST_FILE), 'utf8'))?.files ?? null;
    } catch {
      components = null;
    }
    lastEvidence = writeEvidence({ dataDir: installation.dataDir, installationId, product: ctx.productName, version: ctx.version, buildNumber: ctx.buildNumber, publisher: ctx.publisher, choices: lastChoices, scan: lastScan, progress: lastProgress, verification: lastVerification, journal: installation.journal, components });
    installation.log(`Evidence: ${lastEvidence.files.length} documents in ${lastEvidence.dir} (${lastEvidence.integrity})`);
    return lastEvidence;
  });
  h('exportEvidence', async (): Promise<string | null> => {
    if (!installation || !lastEvidence) throw new Error('No evidence has been generated yet.');
    const r = await dialog.showOpenDialog(win, { title: 'Choose where to copy the evidence package (for example a USB stick)', properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    return exportEvidence(evidenceDir(installation.dataDir, installationId), r.filePaths[0], installationId);
  });
  // The evidence folder is closed to Windows users (Explorer cannot open it): the report is saved where the user chooses.
  h('openInstallationReport', async (): Promise<string | null> => {
    const ctx = await getContext();
    if (!lastChoices || !lastProgress || !lastVerification) throw new Error('The installation has not been verified yet.');
    const r = await dialog.showSaveDialog(win, { title: 'Save the Installation Report', defaultPath: path.join(app.getPath('documents'), `NxGen-Installation-Report-${installationId}.html`), filters: [{ name: 'Report (web page)', extensions: ['html'] }] });
    if (r.canceled || !r.filePath) return null;
    writeFileSync(r.filePath, installationReportHtml({ installationId, product: ctx.productName, version: ctx.version, buildNumber: ctx.buildNumber, publisher: ctx.publisher, choices: lastChoices, progress: lastProgress, verification: lastVerification, evidenceDir: lastEvidence?.dir ?? null }));
    installation?.log(`Installation report saved to ${r.filePath}`);
    void shell.openPath(r.filePath);
    return r.filePath;
  });
  h('saveActivationKey', async (key: string): Promise<string | null> => {
    if (!installation) return 'Nothing has been installed yet.';
    return installation.saveActivationKey(key);
  });
  h('finish', async (startNxGen: boolean) => {
    const exe = installation?.exe;
    // The Windows service the installation started is NxGen from now on: it keeps running.
    await installation?.close().catch(() => undefined);
    installation = null;
    if (startNxGen && exe && lastProgress?.state === 'DONE') {
      // NxGen is one-instance: give the lock up first. Through Explorer it starts as the signed-in user, not elevated.
      app.releaseSingleInstanceLock();
      spawn('explorer.exe', [exe], { detached: true, stdio: 'ignore' }).unref();
    }
    app.quit();
  });
  h('quit', async () => {
    if (installing) return;
    await installation?.close().catch(() => undefined);
    installation = null;
    app.quit();
  });
  // While a step runs the window stays: half an installation is worse than a slow one.
  win.on('close', (e) => {
    if (installing) e.preventDefault();
  });

  win.on('closed', () => {
    void installation?.close().catch(() => undefined);
    for (const name of ['getContext', 'verifyPackage', 'checkLocations', 'lockedLocations', 'browseFolder', 'scan', 'exportReadiness', 'plan', 'install', 'verifyInstallation', 'generateEvidence', 'exportEvidence', 'openInstallationReport', 'saveActivationKey', 'finish', 'quit']) ipcMain.removeHandler(`installer:${name}`);
  });
  // Smoke test (NXGEN_INSTALLER_SMOKE_SHOT=<png>): open at NXGEN_INSTALLER_SCREEN, screenshot, print the scan, quit.
  const smokeShot = process.env.NXGEN_INSTALLER_SMOKE_SHOT;
  const screen = Number(process.env.NXGEN_INSTALLER_SCREEN) || 0;
  win.once('ready-to-show', () => win.show());
  void win.loadFile(path.join(options.uiDir, 'index.html'), screen > 1 ? { query: { screen: String(screen), fast: '1' } } : undefined);
  if (smokeShot) {
    win.webContents.on('console-message', (_e, _level, message) => console.log(`[installer-ui] ${message}`));
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          const state = await win.webContents.executeJavaScript('document.body.innerText.slice(0, 4000)');
          console.log(`[installer-smoke] screen text:\n${state}`);
          writeFileSync(smokeShot, (await win.webContents.capturePage()).toPNG());
          console.log(`[installer-smoke] saved ${smokeShot}`);
        } catch (err) {
          console.error(`[installer-smoke] ${(err as Error).message}`);
        }
        app.quit();
      }, Number(process.env.NXGEN_INSTALLER_SMOKE_WAIT_MS) || 12_000);
    });
  }
  return win;
}

/** How many database migrations the package carries (shown in the installation plan). */
function migrationCount(packaged: boolean): number | null {
  const dir = packaged ? path.join(process.resourcesPath, 'server', 'dist', 'database', 'migrations') : path.resolve(__dirname, '..', '..', '..', 'server', 'src', 'database', 'migrations');
  try {
    return readdirSync(dir).filter((f) => f.endsWith('.sql')).length;
  } catch {
    return null;
  }
}
