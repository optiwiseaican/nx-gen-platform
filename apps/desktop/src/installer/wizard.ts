/**
 * The Smart Installer window (NxGen.exe --smart-installer): one BrowserWindow with the wizard screens,
 * and the typed IPC behind window.installer. Every real action happens here in the main process; the
 * screens only render. Phase 1: screens 1–8 (read-only checks); installing itself is phase 2.
 */
import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import * as path from 'path';
import { loadShellTrustedKeys } from '../license-check';
import { machineDirectory } from '../service';
import { runScan } from './checks';
import { checkLocations, defaultLocations, lockedLocations } from './locations';
import { verifyPackage } from './package-verify';
import { buildPlan } from './plan';
import { BUILD_NUMBER, newInstallationId, PRODUCT_NAME, PRODUCT_VERSION, PUBLISHER } from './product';
import { createRealHost } from './real-host';
import type { InstallationPlan, InstallerChoices, InstallerContext, LocationReport, Locations, PackageVerification, ScanProgress, ScanResult } from './types';

/** Steps the wizard can run in this build; 9–12 (install, verify, evidence, complete) are phase 2–3. */
const AVAILABLE_STEPS = 8;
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

export function openSmartInstaller(options: { configDir: string; localBuild: boolean; uiDir: string; preload: string }): BrowserWindow {
  const packaged = app.isPackaged;
  const packageDir = packaged ? path.dirname(process.resourcesPath) : null;
  const machineDir = machineDirectory(app.getPath('userData'));
  const host = createRealHost({
    packageDir,
    machineDir,
    moduleDirs: packaged ? [path.join(process.resourcesPath, 'server')] : [path.resolve(__dirname, '..', '..', '..', '..')],
  });
  const trustedKeys = loadShellTrustedKeys(options.configDir, packaged && !options.localBuild);
  const installationId = newInstallationId();
  const payloadBytes = packageDir ? folderSize(packageDir) : PAYLOAD_ESTIMATE;
  let context: Promise<InstallerContext> | null = null;

  const getContext = () => {
    if (!context)
      context = (async (): Promise<InstallerContext> => {
        const existing = await host.existingNxGen();
        return {
          productName: PRODUCT_NAME,
          version: PRODUCT_VERSION,
          buildNumber: BUILD_NUMBER,
          publisher: PUBLISHER,
          installationId,
          platform: process.platform,
          packageDir,
          payloadBytes,
          defaults: defaultLocations(process.platform, process.env, homedir()),
          existing,
          availableSteps: AVAILABLE_STEPS,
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
  h('verifyPackage', (): Promise<PackageVerification> => verifyPackage({ packageDir, setupFile: packaged ? process.execPath : null, trustedKeys }));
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
  h('quit', async () => {
    app.quit();
  });

  win.on('closed', () => {
    for (const name of ['getContext', 'verifyPackage', 'checkLocations', 'lockedLocations', 'browseFolder', 'scan', 'exportReadiness', 'plan', 'quit']) ipcMain.removeHandler(`installer:${name}`);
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
