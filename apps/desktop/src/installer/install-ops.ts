/**
 * What the install engine's steps really do on the computer (engine.ts runs them in order), and the
 * verification of the result (screen 10). Windows is the target; the file and folder work is the same
 * everywhere, and the Windows-only parts (permissions, registry, shortcuts, IDS setup) are skipped elsewhere
 * so the flow can be exercised on a development Mac.
 *
 * Never removes the controlled-data folder or anything in it.
 */
import { ChildProcess, execFile, spawn } from 'child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { cp } from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import type { TrustedKey } from '@crescent/licensing';
import { LocalDatabase } from '@crescent/local-postgres';
import { checkLicense } from '../license-check';
import { ACTIVATION_KEY_FILE, INSTALL_RECORD_FILE, InstallRecord, readServiceSettings, readServiceState, SERVICE_ENV_FILE, serviceLogDirectory, ServicePhase, serviceStatePath } from '../service';
import { SERVICE_PORT } from './checks';
import type { InstallOps } from './engine';
import { fileMismatches, MANIFEST_FILE, parseManifest, withoutAsar } from './manifest';
import { PRODUCT_VERSION, PUBLISHER } from './product';
import type { ExistingInstallation, InstallationVerificationReport, Locations, VerificationGroup, VerificationItem } from './types';
import { aclCommands, applyAcl, broadAccess, deleteService, folderSddl, hostScriptPath, protectedFolders, queryService, readableFileCommand, registerService, SERVICE_ACCOUNT, SERVICE_NAME, startWindowsService, stopWindowsService, wrapperPath } from './windows-service';

const run = promisify(execFile);

/** The Windows "Apps" entry; the scan finds an installed NxGen by this DisplayName. */
export const UNINSTALL_KEY = 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\NxGen';
export const UNINSTALL_FLAG = '--uninstall';
/** Not copied to the computer: the IDS setup is run from the package and only needed once. */
const NOT_INSTALLED = (rel: string) => rel === 'resources/ids-peak' || rel.startsWith('resources/ids-peak/');

export interface InstallationOptions {
  /** The unpacked package: NxGen.exe, resources\, manifest.json. */
  packageDir: string;
  locations: Locations;
  /** The installation being upgraded (null for a new installation). */
  existing?: ExistingInstallation | null;
  /** C:\ProgramData\NxGen: install.json is always written here. */
  programDataDir: string;
  installationId: string;
  buildNumber: string;
  localBuild: boolean;
  licensePortalUrl?: string;
  trustedKeys: TrustedKey[];
  /** Creates a .lnk (Electron's shell.writeShortcutLink); absent off Windows. */
  writeShortcut?: (file: string, target: string, description: string) => boolean;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

export function shortcutFiles(env: NodeJS.ProcessEnv): string[] {
  const programData = env.ProgramData || 'C:\\ProgramData';
  const publicDir = env.PUBLIC || 'C:\\Users\\Public';
  return [path.win32.join(programData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'NxGen.lnk'), path.win32.join(publicDir, 'Desktop', 'NxGen.lnk')];
}

/** A licence that is on the computer but not in force is not the same as none: say which. */
const notActive = (s: { state: string; errorCode: string | null }) => (s.state === 'NOT_ACTIVATED' ? 'not activated yet' : `licence not in force: ${s.state}${s.errorCode ? `, ${s.errorCode}` : ''}`);

export class Installation implements InstallOps {
  readonly logFile: string | null;
  readonly journal: { at: string; line: string }[] = [];
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly win: boolean;
  private programExisted = false;
  private recordBefore: string | null | undefined;
  private database: LocalDatabase | null = null;
  private databaseUrl: string | undefined;
  /** Off Windows (development): the service host run directly, in place of the Windows service. */
  private host: ChildProcess | null = null;
  private hostExit: number | null | undefined;
  private serviceExisted = false;
  private files = 0;

  constructor(readonly o: InstallationOptions) {
    this.platform = o.platform ?? process.platform;
    this.env = o.env ?? process.env;
    this.win = this.platform === 'win32';
    let logFile: string | null = null;
    try {
      const dir = path.join(o.programDataDir, 'logs');
      mkdirSync(dir, { recursive: true });
      logFile = path.join(dir, `installer-${o.installationId}.log`);
      writeFileSync(logFile, `NxGen Smart Installer ${PRODUCT_VERSION} (build ${o.buildNumber}) · ${o.installationId} · ${os.hostname()} · ${os.userInfo().username}\n`);
    } catch {
      logFile = null; // the journal is still kept in memory and written into the evidence
    }
    this.logFile = logFile;
  }

  get exe(): string {
    return path.join(this.o.locations.application, this.win ? 'NxGen.exe' : 'NxGen');
  }
  get resources(): string {
    return path.join(this.o.locations.application, 'resources');
  }
  get dataDir(): string {
    return this.o.locations.data;
  }

  log(line: string): void {
    const at = new Date().toISOString();
    this.journal.push({ at, line });
    if (this.logFile)
      try {
        appendFileSync(this.logFile, `${at} ${line}\n`);
      } catch {
        /* the journal in memory is the record */
      }
  }

  /** Where the NxGen service and its host write their logs. */
  get serviceLog(): string {
    return path.join(serviceLogDirectory(this.dataDir), 'service.log');
  }
  private settings(): Record<string, string> {
    return readServiceSettings([path.join(this.dataDir, SERVICE_ENV_FILE)]);
  }

  // ---- steps ------------------------------------------------------------------------------------

  async backupData(): Promise<string> {
    const target = path.join(this.o.locations.backup, `pre-upgrade-${this.o.installationId}`);
    // An installation that runs as a Windows service is stopped here; it is started again by the new program.
    if (this.win && (await queryService()).exists) {
      this.log('  stopping the NxGen Windows service');
      if (!(await stopWindowsService())) throw new Error('The NxGen Windows service did not stop. Restart Windows, then run the setup again.');
    }
    if (existsSync(path.join(this.dataDir, 'database', 'pgdata', 'postmaster.pid')) && (await this.oldDatabase()?.isRunning())) {
      // Left running by a service that was cut short: stopped the ordinary way (open work is rolled back).
      await this.oldDatabase()?.stop(true);
      if (await this.oldDatabase()?.isRunning()) throw new Error('The NxGen database is still running. Close NxGen on this computer (every Windows user), then run the setup again.');
    }
    let bytes = 0;
    let files = 0;
    for (const part of ['database', 'data']) {
      const from = path.join(this.dataDir, part);
      if (!existsSync(from)) continue;
      await cp(from, path.join(target, part), { recursive: true, force: true });
      const walk = (d: string) => {
        for (const name of readdirSync(d)) {
          const full = path.join(d, name);
          const st = statSync(full);
          if (st.isDirectory()) walk(full);
          else {
            files++;
            bytes += st.size;
          }
        }
      };
      walk(path.join(target, part));
    }
    if (!files) return 'Nothing to back up yet';
    return `${files} files, ${Math.round(bytes / 1024 ** 2)} MB → ${target}`;
  }

  /** The database in the data folder, driven with the package's own pg_ctl (the earlier program may be gone). */
  private oldDatabase(): LocalDatabase | null {
    const bin = path.join(this.o.packageDir, 'resources', 'postgres');
    if (!LocalDatabase.available(bin, this.platform)) return null;
    return new LocalDatabase({ binariesDir: bin, dir: path.join(this.dataDir, 'database'), platform: this.platform });
  }

  /**
   * Everything here runs with Electron's asar handling off. With it on, merely asking whether
   * resources\app.asar exists makes Electron open the archive and keep it open, and Windows then refuses to
   * delete the file for as long as this installer runs (EBUSY).
   */
  removeOldProgram(): Promise<string> {
    return withoutAsar(() => this.removeOldProgramFiles());
  }

  private async removeOldProgramFiles(): Promise<string> {
    const dir = this.o.existing?.installDir ?? this.o.locations.application;
    if (!existsSync(dir)) return 'Already removed';
    const w = this.win ? path.win32 : path;
    const norm = (p: string) => w.normalize(p).replace(/[\\/]+$/, '').toLowerCase();
    // The folder is removed only when it is an NxGen program folder and holds no records.
    if (norm(dir).length <= 3 || w.dirname(norm(dir)) === norm(dir)) throw new Error(`${dir} is a drive root`);
    if (norm(this.dataDir) === norm(dir) || norm(this.dataDir).startsWith(norm(dir) + w.sep)) throw new Error(`The data folder (${this.dataDir}) is inside the program folder; nothing was removed`);
    // NxGen.exe may already be gone when an earlier attempt was interrupted part-way: the rest still identifies it.
    const marks = [this.win ? 'NxGen.exe' : 'NxGen', path.join('resources', 'app.asar'), path.join('resources', 'server'), 'Uninstall NxGen.exe'];
    if (!marks.some((m) => existsSync(path.join(dir, m))))
      throw new Error(`${dir} does not look like an NxGen program folder. Uninstall NxGen in Windows Settings → Apps, then run the setup again.`);
    // Not with the earlier setup's own uninstaller: it closes every running NxGen.exe, and this installer is one.
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 500 });
    } catch (err) {
      throw new Error(`${(err as Error).message}. A program is using this file: close NxGen for every Windows user of this computer (or restart Windows), then run the setup again.`);
    }
    if (existsSync(dir)) throw new Error(`${dir} could not be removed: a file in it is in use. Close NxGen and run the setup again.`);
    // The earlier setup's entry in Windows "Apps" (ours is written later under its own name).
    const key = this.o.existing?.registryKey;
    if (this.win && key && /\\Uninstall\\[^\\]+$/i.test(key) && key.toLowerCase() !== UNINSTALL_KEY.toLowerCase())
      await run('reg', ['delete', key, '/f'], { windowsHide: true }).catch((e) => this.log(`  the earlier Windows entry ${key} was not removed: ${(e as Error).message}`));
    return 'Program folder and its Windows entry removed; records untouched';
  }

  async installCamera(): Promise<string> {
    const dir = path.join(this.o.packageDir, 'resources', 'ids-peak');
    const config = JSON.parse(readFileSync(path.join(dir, 'install.json'), 'utf8')) as { setup: string; arguments?: string; installedCheck?: string };
    if (config.installedCheck && existsSync(config.installedCheck)) return 'IDS peak is already installed';
    if (!this.win) return 'Skipped (Windows only)';
    const args = (config.arguments ?? '').split(/\s+/).filter(Boolean);
    const code = await new Promise<number | null>((resolve, reject) => {
      const child = execFile(path.join(dir, config.setup), args, { windowsHide: true, timeout: 20 * 60_000 }, () => undefined);
      child.on('error', reject);
      child.on('exit', resolve);
    });
    if (code !== 0 && code !== 3010) throw new Error(`The IDS setup ended with code ${code}. NxGen is installed without it; install IDS peak separately to use the TLC camera.`);
    return code === 3010 ? 'Installed; Windows asks for a restart to finish the camera driver' : 'Installed';
  }

  async copyProgram(): Promise<string> {
    const to = this.o.locations.application;
    this.programExisted = existsSync(to) && readdirSync(to).length > 0;
    const from = this.o.packageDir;
    let bytes = 0;
    this.files = 0;
    const skipped: string[] = [];
    await withoutAsar(async () => {
      // Only what the release manifest lists is installed: a file the build tools left in the package after
      // the manifest was made has no checksum to be verified against, and stays out.
      const manifest = existsSync(path.join(from, MANIFEST_FILE)) ? parseManifest(readFileSync(path.join(from, MANIFEST_FILE), 'utf8')) : null;
      const listed = manifest ? new Set(manifest.files.map((f) => f.path.toLowerCase())) : null;
      await cp(from, to, {
        recursive: true,
        force: true,
        filter: (src) => {
          const rel = path.relative(from, src).split(path.sep).join('/');
          if (NOT_INSTALLED(rel)) return false;
          if (!listed || !rel || rel === MANIFEST_FILE || statSync(src).isDirectory() || listed.has(rel.toLowerCase())) return true;
          skipped.push(rel);
          return false;
        },
      });
      const walk = (d: string) => {
        for (const name of readdirSync(d)) {
          const full = path.join(d, name);
          const st = statSync(full);
          if (st.isDirectory()) walk(full);
          else {
            this.files++;
            bytes += st.size;
          }
        }
      };
      walk(to);
    });
    if (!existsSync(path.join(this.resources, 'server', 'dist', 'main.js'))) throw new Error(`The NxGen service was not copied to ${this.resources}`);
    if (skipped.length) this.log(`  not installed (not in the release manifest): ${skipped.join(', ')}`);
    return `${this.files} files, ${Math.round(bytes / 1024 ** 2)} MB → ${to}${skipped.length ? `; ${skipped.length} unlisted file(s) left out` : ''}`;
  }

  async removeProgram(): Promise<void> {
    // Only what this run put there: a folder that already held files before is left alone.
    if (this.programExisted) return;
    await withoutAsar(() => rmSync(this.o.locations.application, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }));
  }

  async createFolders(): Promise<string> {
    const { data, backup } = this.o.locations;
    for (const dir of [data, path.join(data, 'data'), path.join(data, 'database'), serviceLogDirectory(data), path.join(this.o.programDataDir, 'logs'), backup]) mkdirSync(dir, { recursive: true });
    if (!this.win) return `${data}; ${backup}`;
    // The records belong to the NxGen service account, SYSTEM and Administrators. A signed-in Windows user
    // reaches them through NxGen only; what an earlier setup granted to the Users group is taken away.
    await applyAcl(aclCommands(this.aclTargets()), (line) => this.log(line));
    return `${protectedFolders(this.aclTargets()).join('; ')} — ${SERVICE_ACCOUNT}, SYSTEM and Administrators only`;
  }

  private aclTargets() {
    return { programDataDir: this.o.programDataDir, data: this.o.locations.data, backup: this.o.locations.backup };
  }

  /** The Windows service that runs the database and the NxGen service, registered stopped. */
  async registerService(): Promise<string> {
    if (!this.win) return 'Skipped (Windows only): the service host is run directly';
    const wrapper = wrapperPath(this.resources);
    if (!existsSync(wrapper) || !existsSync(hostScriptPath(this.resources))) throw new Error(`The NxGen Windows service is not in the package (${wrapper})`);
    this.serviceExisted = (await queryService()).exists;
    for (const note of await registerService(wrapper)) this.log(`  ${note}`);
    return `Service "${SERVICE_NAME}", account ${SERVICE_ACCOUNT}, starts with Windows`;
  }

  async unregisterService(): Promise<void> {
    if (!this.win || this.serviceExisted) return;
    await deleteService();
  }

  private record(): InstallRecord {
    const { application, data, backup } = this.o.locations;
    return { format: 'NXINSTALL-1', installationId: this.o.installationId, version: PRODUCT_VERSION, buildNumber: this.o.buildNumber, installedAt: new Date().toISOString(), installedBy: 'SMART_INSTALLER', application, data, backup, ...(this.win ? { service: SERVICE_NAME } : {}) };
  }

  async writeInstallRecord(): Promise<string> {
    const fixed = path.join(this.o.programDataDir, INSTALL_RECORD_FILE);
    this.recordBefore = existsSync(fixed) ? readFileSync(fixed, 'utf8') : null;
    const text = `${JSON.stringify(this.record(), null, 2)}\n`;
    mkdirSync(this.o.programDataDir, { recursive: true });
    writeFileSync(fixed, text);
    // A copy travels with the data folder when that is somewhere else.
    const beside = path.join(this.dataDir, INSTALL_RECORD_FILE);
    if (path.resolve(beside) !== path.resolve(fixed)) writeFileSync(beside, text);
    // NxGen, opened by a signed-in user, reads from it where the installation is and how it runs.
    if (this.win) await applyAcl([readableFileCommand(fixed)], (line) => this.log(line));
    return fixed;
  }

  async removeInstallRecord(): Promise<void> {
    const fixed = path.join(this.o.programDataDir, INSTALL_RECORD_FILE);
    if (this.recordBefore === undefined) return;
    if (this.recordBefore === null) rmSync(fixed, { force: true });
    else writeFileSync(fixed, this.recordBefore);
  }

  private db(): LocalDatabase {
    if (!this.database) this.database = new LocalDatabase({ binariesDir: path.join(this.resources, 'postgres'), dir: path.join(this.dataDir, 'database'), platform: this.platform });
    return this.database;
  }

  /**
   * Starts NxGen the way it will run from now on: the Windows service (off Windows, in development, the same
   * service host as a child process). The service creates the database cluster when there is none — as its
   * own account, which is the one that owns the records — starts it, checks the installation and starts the
   * NxGen service. This step and the next three follow it through <data>\logs\service-state.json.
   */
  async createDatabase(): Promise<string> {
    if (!LocalDatabase.available(path.join(this.resources, 'postgres'), this.platform)) throw new Error(`The built-in database is not in the package (${path.join(this.resources, 'postgres')})`);
    const existed = existsSync(path.join(this.db().dataDir, 'PG_VERSION'));
    rmSync(serviceStatePath(this.dataDir), { force: true });
    if (this.win) await startWindowsService();
    else this.startHost();
    const credentials = path.join(this.dataDir, 'database', 'credentials.json');
    await this.waitForPhase(['PLATFORM', 'SERVICE', 'RUNNING'], 180_000, 'The database was not created', () => existsSync(credentials) && existsSync(path.join(this.db().dataDir, 'PG_VERSION')));
    return existed ? 'Existing NxGen database kept (records are never deleted)' : 'PostgreSQL 16 cluster created; random password; 127.0.0.1:47811 only';
  }

  async startDatabase(): Promise<string> {
    await this.waitForPhase(['PLATFORM', 'SERVICE', 'RUNNING'], 150_000, 'The database did not start');
    this.databaseUrl = this.db().connectionUrl();
    return this.win ? `Running on 127.0.0.1:47811 inside the Windows service "${SERVICE_NAME}"` : 'Running on 127.0.0.1:47811';
  }

  private startHost(): void {
    const child = spawn(this.exe, [hostScriptPath(this.resources)], {
      cwd: this.resources,
      env: { ...this.env, ELECTRON_RUN_AS_NODE: '1', NXGEN_HOST_STOP: 'stdin', NXGEN_MACHINE_DIR: this.dataDir, NXGEN_RESOURCES: this.resources },
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
    });
    this.host = child;
    this.hostExit = undefined;
    child.on('error', () => (this.hostExit = null));
    child.on('exit', (code) => {
      this.hostExit = code;
      this.host = null;
    });
  }

  /** Waits until the service host reports one of the phases; its own failure message becomes the error. */
  private async waitForPhase(phases: ServicePhase[], timeoutMs: number, what: string, alsoDone?: () => boolean): Promise<void> {
    const where = `see ${path.join(serviceLogDirectory(this.dataDir), 'service-host.log')}`;
    const deadline = Date.now() + timeoutMs;
    for (let n = 0; ; n++) {
      const state = readServiceState(this.dataDir);
      if (state?.phase === 'FAILED') throw new Error(state.error || `${what}; ${where}`);
      if ((state && phases.includes(state.phase)) || alsoDone?.()) return;
      if (!this.win && this.hostExit !== undefined) throw new Error(`${what}: the service host ended (exit ${this.hostExit}); ${where}`);
      // Windows restarts a service that ended; one that stays stopped never got as far as its own log.
      if (this.win && n % 6 === 5 && !state && (await queryService()).state === 'STOPPED')
        throw new Error(`${what}: the Windows service "${SERVICE_NAME}" stopped at once; see ${path.join(this.o.programDataDir, 'logs', 'service-wrapper.log')} and the Windows event log`);
      if (Date.now() > deadline) throw new Error(`${what} within ${Math.round(timeoutMs / 1000)} seconds; ${where}`);
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  async initializePlatform(): Promise<string> {
    await this.waitForPhase(['SERVICE', 'RUNNING'], 120_000, 'The installation could not be recorded');
    const report = this.installationReport();
    return report?.platformInstanceId ? `Platform Instance ${report.platformInstanceId}` : 'Recorded';
  }

  async startService(): Promise<string> {
    await this.waitForPhase(['RUNNING'], 60_000, 'The NxGen service did not start');
    const deadline = Date.now() + 180_000;
    for (;;) {
      const status = await checkLicense(`http://127.0.0.1:${SERVICE_PORT}`, this.o.trustedKeys);
      if (status.kind !== 'SERVICE_UNAVAILABLE') return `Schema applied; service answering on 127.0.0.1:${SERVICE_PORT} (licence: ${status.kind === 'VERIFIED' ? 'active' : status.kind === 'NOT_ACTIVE' ? notActive(status) : 'rejected'})`;
      const state = readServiceState(this.dataDir);
      if (state?.phase === 'FAILED') throw new Error(state.error || `The NxGen service stopped while starting; see ${this.serviceLog}`);
      if (Date.now() > deadline) throw new Error(`The NxGen service did not answer within 3 minutes; see ${this.serviceLog}`);
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  async createShortcuts(): Promise<string> {
    if (!this.win || !this.o.writeShortcut) return 'Skipped (Windows only)';
    const made: string[] = [];
    for (const file of shortcutFiles(this.env)) {
      mkdirSync(path.dirname(file), { recursive: true });
      if (this.o.writeShortcut(file, this.exe, 'NxGen Compliance Platform')) made.push(file);
    }
    if (!made.length) throw new Error('Windows refused to create the shortcuts');
    return 'Start menu and desktop, for all users';
  }

  async removeShortcuts(): Promise<void> {
    if (!this.win) return;
    for (const file of shortcutFiles(this.env)) rmSync(file, { force: true });
  }

  async registerUninstall(): Promise<string> {
    if (!this.win) return 'Skipped (Windows only)';
    const set = (name: string, value: string, type = 'REG_SZ') => run('reg', ['add', UNINSTALL_KEY, '/v', name, '/t', type, '/d', value, '/f', '/reg:64'], { windowsHide: true });
    await set('DisplayName', 'NxGen');
    await set('DisplayVersion', PRODUCT_VERSION);
    await set('Publisher', PUBLISHER);
    await set('InstallLocation', this.o.locations.application);
    await set('DisplayIcon', `${this.exe},0`);
    await set('UninstallString', `"${this.exe}" ${UNINSTALL_FLAG}`);
    await set('NoModify', '1', 'REG_DWORD');
    await set('NoRepair', '1', 'REG_DWORD');
    return 'Windows Settings → Apps → NxGen';
  }

  async unregisterUninstall(): Promise<void> {
    if (!this.win) return;
    await run('reg', ['delete', UNINSTALL_KEY, '/f', '/reg:64'], { windowsHide: true }).catch(() => undefined);
  }

  /** Rollback: stops what this run started. */
  async stopAll(): Promise<void> {
    if (this.win) {
      if ((await queryService()).exists) await stopWindowsService();
      return;
    }
    await this.close();
  }

  /**
   * The installer is closing. On Windows the service it started is NxGen from now on and stays running; the
   * development stand-in (the service host as a child process) is stopped.
   */
  async close(): Promise<void> {
    const host = this.host;
    if (!host) return;
    this.host = null;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        host.kill();
        resolve();
      }, 90_000);
      host.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
      host.stdin?.end();
    });
  }

  saveActivationKey(key: string): string | null {
    const k = key.trim().toUpperCase();
    if (!k) return null;
    if (!k.startsWith('NXG') || k.length < 15) return 'The activation key starts with NXG, for example NXG-7K3M-QW9P-X2TA.';
    writeFileSync(path.join(this.dataDir, ACTIVATION_KEY_FILE), k);
    this.log('Activation key saved for the first start of NxGen');
    return null;
  }

  // ---- verification (screen 10) -------------------------------------------------------------------

  installationReport(): { installationId?: string; verification?: string; platformInstanceId?: string | null; checks?: { id: string; label: string; status: 'PASS' | 'WARNING' | 'FAIL'; detail?: string }[] } | null {
    try {
      return JSON.parse(readFileSync(path.join(this.settings().NXGEN_DATA_DIR || path.join(this.dataDir, 'data'), 'platform', 'installation-report.json'), 'utf8'));
    } catch {
      return null;
    }
  }

  async verify(): Promise<InstallationVerificationReport> {
    /**
     * One verification: how it was checked, what was expected, and what was found. `fn` returns what was
     * found (or a whole item); when it throws, the message is both the finding and the reason for the failure.
     */
    const item = async (label: string, method: string, expected: string, fn: () => Promise<string | VerificationItem | void> | string | VerificationItem | void): Promise<VerificationItem> => {
      try {
        const r = await fn();
        if (r && typeof r === 'object') return { method, expected, ...r };
        return { label, status: 'PASS', method, expected, actual: r || expected, ...(r ? { detail: r } : {}) };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { label, status: 'FAIL', method, expected, actual: message, detail: message };
      }
    };
    const present = (file: string) => {
      if (!existsSync(file)) throw new Error(`Missing: ${file}`);
      return `${file} (${statSync(file).size} bytes)`;
    };
    const app = this.o.locations.application;

    const files: VerificationItem[] = await withoutAsar(async () => {
      const manifest = existsSync(path.join(app, MANIFEST_FILE)) ? parseManifest(readFileSync(path.join(app, MANIFEST_FILE), 'utf8')) : null;
      const listed = manifest?.files.filter((f) => !NOT_INSTALLED(f.path)) ?? [];
      return [
        await item('Program files match the package manifest', `SHA-256 of every file in ${app} compared with manifest.json`, `${listed.length} files identical`, async () => {
          if (!manifest) throw new Error('manifest.json is missing from the installed program');
          const bad = await fileMismatches(manifest.files, app, NOT_INSTALLED);
          if (bad.length) throw new Error(`${bad.length} files differ: ${bad.slice(0, 4).join(', ')}${bad.length > 4 ? ', …' : ''}`);
          return `${listed.length} files identical (SHA-256)`;
        }),
        await item('No program file outside the manifest', `Every file in ${app} looked up in manifest.json`, 'None', () => {
          if (!manifest) throw new Error('manifest.json is missing from the installed program');
          const known = new Set(listed.map((f) => f.path.toLowerCase()));
          const extra: string[] = [];
          const walk = (d: string) => {
            for (const name of readdirSync(d)) {
              const full = path.join(d, name);
              if (statSync(full).isDirectory()) walk(full);
              else {
                const rel = path.relative(app, full).split(path.sep).join('/');
                if (rel !== MANIFEST_FILE && !known.has(rel.toLowerCase())) extra.push(rel);
              }
            }
          };
          walk(app);
          if (extra.length) throw new Error(`${extra.length} unlisted: ${extra.slice(0, 4).join(', ')}${extra.length > 4 ? ', …' : ''}`);
          return 'None';
        }),
        await item('NxGen service', 'File present', 'resources/server/dist/main.js', () => present(path.join(this.resources, 'server', 'dist', 'main.js'))),
        await item('NxGen screens', 'File present', 'resources/web/index.html', () => present(path.join(this.resources, 'web', 'index.html'))),
        await item('Database engine', 'File present', 'resources/postgres/bin/postgres', () => present(path.join(this.resources, 'postgres', 'bin', this.win ? 'postgres.exe' : 'postgres'))),
        await item('Camera helper', 'Folder present', 'resources/camera-helper', (): VerificationItem | string => {
          const dir = path.join(this.resources, 'camera-helper');
          if (!existsSync(dir)) return { label: 'Camera helper', status: 'INFO', actual: 'Not part of this package', detail: 'Not part of this package' };
          return dir;
        }),
      ];
    });

    const database: VerificationItem[] = [
      await item('Database service', 'pg_ctl status on the data folder', 'Server running', async () => {
        if (!(await this.db().isRunning())) throw new Error(`Not running; see ${this.db().logFile}`);
        return 'Running';
      }),
    ];
    try {
      // The PostgreSQL client of the installed service: the same one NxGen itself connects with.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { Client } = require(require.resolve('pg', { paths: [path.join(this.resources, 'server')] })) as { Client: new (c: { connectionString: string; connectionTimeoutMillis: number }) => { connect(): Promise<void>; query(sql: string): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> } };
      const client = new Client({ connectionString: this.databaseUrl ?? this.db().connectionUrl(), connectionTimeoutMillis: 15_000 });
      await client.connect();
      try {
        const v = await client.query("SELECT current_setting('server_version') AS v");
        database.push({ label: 'Database connection', status: 'PASS', method: 'Signed in to 127.0.0.1:47811 with the stored credentials; SELECT server_version', expected: 'PostgreSQL 16', actual: `PostgreSQL ${String(v.rows[0].v)}`, detail: `PostgreSQL ${String(v.rows[0].v)}` });
        const expectedMigrations = readdirSync(path.join(this.resources, 'server', 'dist', 'database', 'migrations')).filter((f) => f.endsWith('.sql')).length;
        database.push(
          await item('Schema version', 'Rows of schema_migrations counted against the migration files of the package', `${expectedMigrations} migrations applied`, async () => {
            const where = await client.query("SELECT table_schema AS s FROM information_schema.tables WHERE table_name = 'schema_migrations' LIMIT 1");
            if (!where.rows.length) throw new Error('The schema has not been applied');
            const schema = String(where.rows[0].s).replace(/[^a-z0-9_]/gi, '');
            const applied = await client.query(`SELECT count(*)::int AS n, max(version) AS latest FROM ${schema}.schema_migrations`);
            const n = Number(applied.rows[0].n);
            if (n < expectedMigrations) throw new Error(`${n} of ${expectedMigrations} migrations applied`);
            const tables = await client.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = '${schema}' AND table_type = 'BASE TABLE'`);
            return `${n} migrations applied (latest ${String(applied.rows[0].latest)}); ${Number(tables.rows[0].n)} tables in schema ${schema}`;
          }),
          await item('Read / write test', 'Temporary table created, one value written, read back, table dropped', 'Value read back: 42', async () => {
            await client.query('CREATE TEMP TABLE nx_install_probe (v integer)');
            await client.query('INSERT INTO nx_install_probe VALUES (42)');
            const r = await client.query('SELECT v FROM nx_install_probe');
            await client.query('DROP TABLE nx_install_probe');
            if (Number(r.rows[0]?.v) !== 42) throw new Error(`The value read back (${String(r.rows[0]?.v)}) differs from the value written (42)`);
            return 'Value read back: 42';
          }),
        );
      } finally {
        await client.end();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      database.push({ label: 'Database connection', status: 'FAIL', method: 'Signed in to 127.0.0.1:47811 with the stored credentials', expected: 'Connected', actual: message, detail: message });
    }

    const writable = (dir: string) => {
      const probe = path.join(dir, `.nx-verify-${process.pid}`);
      writeFileSync(probe, 'ok');
      rmSync(probe);
      return `Written and removed in ${dir}`;
    };
    const security: VerificationItem[] = [
      await item('Database listens on this computer only', 'listen_addresses and port read from postgresql.conf; authentication from pg_hba.conf', "listen_addresses = '127.0.0.1'; scram-sha-256", () => {
        const conf = readFileSync(path.join(this.db().dataDir, 'postgresql.conf'), 'utf8');
        if (!/^listen_addresses = '127\.0\.0\.1'/m.test(conf)) throw new Error('postgresql.conf does not restrict listen_addresses to 127.0.0.1');
        const hba = readFileSync(path.join(this.db().dataDir, 'pg_hba.conf'), 'utf8').split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#'));
        const weak = hba.filter((l) => /\b(trust|password|md5)\s*$/.test(l));
        if (weak.length) throw new Error(`pg_hba.conf allows a weaker sign-in: ${weak[0].trim()}`);
        return "listen_addresses = '127.0.0.1', port 47811; every pg_hba.conf rule uses scram-sha-256";
      }),
      await item('Database credentials', 'File present', 'database/credentials.json', () => present(path.join(this.dataDir, 'database', 'credentials.json'))),
      await item('Data folder writable', 'A file written and removed by the installer', 'Writable', () => writable(this.dataDir)),
      await item('Backup folder writable', 'A file written and removed by the installer', 'Writable', () => writable(this.o.locations.backup)),
      ...(await this.verifyPermissions(item)),
      await item('Licence trust keys', 'Public keys in resources/config counted; each key id recomputed from its key', this.o.localBuild ? 'Development keys (a build made on site)' : 'Production keys only', (): VerificationItem | string => {
        const n = this.o.trustedKeys.length;
        if (this.o.localBuild)
          return { label: 'Licence trust keys', status: 'WARNING', actual: `${n} development key(s)`, detail: `This build was made on site and trusts ${n} development licence key(s). A release from Crescent Scientific trusts its production key only; do not use this build for a regulated installation.` };
        if (!n) throw new Error('This release carries no production licence key: no licence can be activated');
        return `${n} production key(s)`;
      }),
    ];

    const report = this.installationReport();
    const services: VerificationItem[] = [
      ...(await this.verifyWindowsService(item)),
      await item('NxGen service answering', `HTTP request to 127.0.0.1:${SERVICE_PORT}; the licence certificate re-verified by the installer`, 'An answer', async () => {
        const status = await checkLicense(`http://127.0.0.1:${SERVICE_PORT}`, this.o.trustedKeys);
        if (status.kind === 'SERVICE_UNAVAILABLE') throw new Error(`No answer on 127.0.0.1:${SERVICE_PORT}; see ${this.serviceLog}`);
        return `Licensing service: ${status.kind === 'VERIFIED' ? 'active' : status.kind === 'NOT_ACTIVE' ? notActive(status) : `rejected (${status.errorCode})`}`;
      }),
      ...(report?.checks ?? []).map((c): VerificationItem => ({ label: c.label, status: c.status, method: "The NxGen service's own installation check (installation-report.json)", expected: 'PASS', actual: c.detail || c.status, ...(c.detail ? { detail: c.detail } : {}) })),
      ...(this.o.existing?.platformInstanceId
        ? [
            await item('Platform Instance kept by the upgrade', 'The identity in installation-report.json compared with the one read before the upgrade', this.o.existing.platformInstanceId, () => {
              const now = report?.platformInstanceId ?? 'none';
              if (now !== this.o.existing!.platformInstanceId) throw new Error(`This computer was ${this.o.existing!.platformInstanceId} before the upgrade and is ${now} now: the earlier identity was not found, so the earlier licence does not apply. The records as they were are in ${path.join(this.o.locations.backup, `pre-upgrade-${this.o.installationId}`)}`);
              return now;
            }),
          ]
        : []),
      ...(report ? [] : [{ label: 'Installation record', status: 'FAIL' as const, method: 'installation-report.json read from the data folder', expected: 'Present', actual: 'Not written', detail: 'installation-report.json was not written' }]),
    ];

    const groups: VerificationGroup[] = [
      { id: 'FILES', title: 'Platform files', items: files },
      { id: 'DATABASE', title: 'Database', items: database },
      { id: 'SECURITY', title: 'Security', items: security },
      { id: 'SERVICES', title: 'Platform services', items: services },
    ];
    const all = groups.flatMap((g) => g.items);
    const result = all.some((i) => i.status === 'FAIL') ? 'FAIL' : all.some((i) => i.status === 'WARNING') ? 'PASS_WITH_WARNING' : 'PASS';
    this.log(`Verification: ${result}`);
    for (const i of all) if (i.status !== 'PASS') this.log(`  ${i.status} ${i.label}${i.detail ? `: ${i.detail}` : ''}`);
    return { verifiedAt: new Date().toISOString(), groups, result, platformInstanceId: report?.platformInstanceId ?? null };
  }

  /** Who Windows lets into the record folders: read back after they were set, not assumed. */
  private async verifyPermissions(item: VerifyItem): Promise<VerificationItem[]> {
    if (!this.win) return [{ label: 'Folder permissions', status: 'INFO', actual: 'Checked on Windows only', detail: 'Checked on Windows only' }];
    const out: VerificationItem[] = [];
    const expected = `${SERVICE_ACCOUNT}, SYSTEM and Administrators only`;
    const check = (label: string, dir: string, allowRead: boolean) =>
      item(label, `Permissions of ${dir} read back from Windows (Get-Acl)`, allowRead ? `${expected}; Users may read` : expected, async () => {
        const read = await folderSddl(dir);
        if ('error' in read) throw new Error(`The permissions of ${dir} could not be read: ${read.error}`);
        const sddl = read.sddl;
        const broad = broadAccess(sddl).filter((b) => !(allowRead && /\(read/.test(b)));
        if (broad.length) throw new Error(`Also open to: ${broad.join(', ')}`);
        return `No access for ordinary Windows users${allowRead ? ' beyond reading' : ''} (${sddl.length > 300 ? `${sddl.slice(0, 300)}…` : sddl})`;
      });
    out.push(await check('Records closed to Windows users: database', path.join(this.dataDir, 'database'), false));
    out.push(await check('Records closed to Windows users: data, keys and licences', path.join(this.dataDir, 'data'), false));
    out.push(await check('Records closed to Windows users: backups', this.o.locations.backup, false));
    out.push(await check('Log folder: read only for Windows users', serviceLogDirectory(this.dataDir), true));
    return out;
  }

  private async verifyWindowsService(item: VerifyItem): Promise<VerificationItem[]> {
    if (!this.win) return [];
    const info = await queryService();
    const wrapper = wrapperPath(this.resources);
    return [
      await item('NxGen Windows service', `sc query ${SERVICE_NAME}`, 'RUNNING', () => {
        if (!info.exists) throw new Error('Not registered');
        if (info.state !== 'RUNNING') throw new Error(`State: ${info.state}`);
        return 'RUNNING';
      }),
      await item('Service account', `sc qc ${SERVICE_NAME}`, `${SERVICE_ACCOUNT} (its own account; not SYSTEM, not a user)`, () => {
        if ((info.account ?? '').toLowerCase() !== SERVICE_ACCOUNT.toLowerCase()) throw new Error(`Runs as ${info.account ?? 'unknown'}`);
        return info.account ?? '';
      }),
      await item('Service starts with Windows', `sc qc ${SERVICE_NAME}`, 'AUTO_START', () => {
        if (!/^AUTO_START/.test(info.startType ?? '')) throw new Error(`Start type: ${info.startType}`);
        return info.startType ?? '';
      }),
      await item('Service program', `sc qc ${SERVICE_NAME}`, `"${wrapper}"`, () => {
        if ((info.binPath ?? '').replace(/"/g, '').toLowerCase() !== wrapper.toLowerCase()) throw new Error(`Runs ${info.binPath}`);
        if (!/^".*"$/.test(info.binPath ?? '')) throw new Error(`The path is not quoted: ${info.binPath}`);
        return info.binPath ?? '';
      }),
    ];
  }
}

type VerifyItem = (label: string, method: string, expected: string, fn: () => Promise<string | VerificationItem | void> | string | VerificationItem | void) => Promise<VerificationItem>;
