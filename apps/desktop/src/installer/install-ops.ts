/**
 * What the install engine's steps really do on the computer (engine.ts runs them in order), and the
 * verification of the result (screen 10). Windows is the target; the file and folder work is the same
 * everywhere, and the Windows-only parts (permissions, registry, shortcuts, IDS setup) are skipped elsewhere
 * so the flow can be exercised on a development Mac.
 *
 * Never removes the controlled-data folder or anything in it.
 */
import { ChildProcess, execFile } from 'child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { cp } from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import type { TrustedKey } from '@crescent/licensing';
import { LocalDatabase } from '@crescent/local-postgres';
import { checkLicense } from '../license-check';
import { ACTIVATION_KEY_FILE, INSTALL_RECORD_FILE, InstallRecord, readServiceSettings, runSmartInstaller, SERVICE_ENV_FILE, ServiceOptions, startService } from '../service';
import { SERVICE_PORT } from './checks';
import type { InstallOps } from './engine';
import { fileMismatches, MANIFEST_FILE, parseManifest, withoutAsar } from './manifest';
import { PRODUCT_VERSION, PUBLISHER } from './product';
import type { ExistingInstallation, InstallationVerificationReport, Locations, VerificationGroup, VerificationItem } from './types';

const run = promisify(execFile);

/** The Windows "Apps" entry; the scan finds an installed NxGen by this DisplayName. */
export const UNINSTALL_KEY = 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\NxGen';
export const UNINSTALL_FLAG = '--uninstall';
/** Not copied to the computer: the IDS setup is run from the package and only needed once. */
const NOT_INSTALLED = (rel: string) => rel === 'resources/ids-peak' || rel.startsWith('resources/ids-peak/');
const USERS_GROUP = '*S-1-5-32-545';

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
  /** Where the service writes its log (the installing user's app folder). */
  userDataPath: string;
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
  private service: ChildProcess | null = null;
  private serviceLog: string | null = null;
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

  private serviceOptions(): ServiceOptions {
    return {
      resourcesPath: this.resources,
      userDataPath: this.o.userDataPath,
      port: SERVICE_PORT,
      localBuild: this.o.localBuild,
      machineDir: this.dataDir,
      databaseUrl: this.databaseUrl,
      licensePortalUrl: this.o.licensePortalUrl,
    };
  }
  private settings(): Record<string, string> {
    return readServiceSettings([path.join(this.dataDir, SERVICE_ENV_FILE)]);
  }

  // ---- steps ------------------------------------------------------------------------------------

  async backupData(): Promise<string> {
    const target = path.join(this.o.locations.backup, `pre-upgrade-${this.o.installationId}`);
    if (existsSync(path.join(this.dataDir, 'database', 'pgdata', 'postmaster.pid')) && (await this.oldDatabaseRunning()))
      throw new Error('The NxGen database is still running. Close NxGen on this computer (every Windows user), then run the setup again.');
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

  /** Whether a database server is using the data folder (asked with the package's own pg_ctl). */
  private async oldDatabaseRunning(): Promise<boolean> {
    const bin = path.join(this.o.packageDir, 'resources', 'postgres');
    if (!LocalDatabase.available(bin, this.platform)) return false;
    return new LocalDatabase({ binariesDir: bin, dir: path.join(this.dataDir, 'database'), platform: this.platform }).isRunning();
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
    await withoutAsar(async () => {
      await cp(from, to, {
        recursive: true,
        force: true,
        filter: (src) => !NOT_INSTALLED(path.relative(from, src).split(path.sep).join('/')),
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
    return `${this.files} files, ${Math.round(bytes / 1024 ** 2)} MB → ${to}`;
  }

  async removeProgram(): Promise<void> {
    // Only what this run put there: a folder that already held files before is left alone.
    if (this.programExisted) return;
    await withoutAsar(() => rmSync(this.o.locations.application, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }));
  }

  async createFolders(): Promise<string> {
    const { data, backup } = this.o.locations;
    for (const dir of [data, path.join(data, 'data'), path.join(data, 'database'), backup]) mkdirSync(dir, { recursive: true });
    if (!this.win) return `${data}; ${backup}`;
    // As the standard setup did: every Windows user of the lab PC works in the one NxGen data folder.
    // (Locking this down needs NxGen to run as a Windows service; it is stated in the Security Baseline.)
    for (const dir of [data, backup]) await run('icacls', [dir, '/grant', `${USERS_GROUP}:(OI)(CI)M`], { windowsHide: true });
    return `${data}; ${backup} — Users group: modify`;
  }

  private record(): InstallRecord {
    const { application, data, backup } = this.o.locations;
    return { format: 'NXINSTALL-1', installationId: this.o.installationId, version: PRODUCT_VERSION, buildNumber: this.o.buildNumber, installedAt: new Date().toISOString(), installedBy: 'SMART_INSTALLER', application, data, backup };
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

  async createDatabase(): Promise<string> {
    if (!LocalDatabase.available(path.join(this.resources, 'postgres'), this.platform)) throw new Error(`The built-in database is not in the package (${path.join(this.resources, 'postgres')})`);
    const created = await this.db().ensureCreated();
    return created ? 'PostgreSQL 16 cluster created; random password; 127.0.0.1:47811 only' : 'Existing NxGen database kept (records are never deleted)';
  }

  async startDatabase(): Promise<string> {
    this.databaseUrl = await this.db().start();
    return 'Running on 127.0.0.1:47811';
  }

  async initializePlatform(): Promise<string> {
    const r = await runSmartInstaller(this.serviceOptions(), this.settings(), this.exe);
    for (const line of r.output.trim().split(/\r?\n/)) if (line) this.log(`  ${line}`);
    if (!r.ok) throw new Error(r.output.trim().split(/\r?\n/).filter((l) => /FAIL|rror/.test(l)).join('; ') || 'The installation could not be recorded');
    const report = this.installationReport();
    return report?.platformInstanceId ? `Platform Instance ${report.platformInstanceId}` : 'Recorded';
  }

  async startService(): Promise<string> {
    const started = startService(this.serviceOptions(), this.settings(), this.exe);
    this.service = started.child;
    this.serviceLog = started.logFile;
    let exited: number | null | undefined;
    started.child.on('exit', (code) => {
      exited = code;
      this.service = null;
    });
    const deadline = Date.now() + 180_000;
    for (;;) {
      const status = await checkLicense(`http://127.0.0.1:${SERVICE_PORT}`, this.o.trustedKeys);
      if (status.kind !== 'SERVICE_UNAVAILABLE') return `Schema applied; service answering on 127.0.0.1:${SERVICE_PORT} (licence: ${status.kind === 'VERIFIED' ? 'active' : status.kind === 'NOT_ACTIVE' ? 'not activated yet' : 'rejected'})`;
      if (exited !== undefined) throw new Error(`The NxGen service stopped while starting (exit ${exited}); see ${started.logFile}`);
      if (Date.now() > deadline) throw new Error(`The NxGen service did not answer within 3 minutes; see ${started.logFile}`);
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

  async stopAll(): Promise<void> {
    const service = this.service;
    if (service) {
      this.service = null;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 10_000);
        service.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
        service.kill();
      });
    }
    await this.database?.stop();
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
    const item = async (label: string, fn: () => Promise<string | VerificationItem | void> | string | VerificationItem | void): Promise<VerificationItem> => {
      try {
        const r = await fn();
        if (r && typeof r === 'object') return r;
        return { label, status: 'PASS', ...(r ? { detail: r } : {}) };
      } catch (err) {
        return { label, status: 'FAIL', detail: err instanceof Error ? err.message : String(err) };
      }
    };
    const must = (file: string) => {
      if (!existsSync(file)) throw new Error(`Missing: ${file}`);
    };

    const files: VerificationItem[] = [
      await item('Program files match the package manifest', () =>
        withoutAsar(() => {
          const manifest = parseManifest(readFileSync(path.join(this.o.locations.application, MANIFEST_FILE), 'utf8'));
          if (!manifest) throw new Error('manifest.json is missing from the installed program');
          const bad = fileMismatches(manifest.files, this.o.locations.application, NOT_INSTALLED);
          if (bad.length) throw new Error(`${bad.length} files differ: ${bad.slice(0, 4).join(', ')}${bad.length > 4 ? ', …' : ''}`);
          return `${manifest.files.filter((f) => !NOT_INSTALLED(f.path)).length} files, SHA-256`;
        }),
      ),
      await item('NxGen service', () => must(path.join(this.resources, 'server', 'dist', 'main.js'))),
      await item('NxGen screens', () => must(path.join(this.resources, 'web', 'index.html'))),
      await item('Database engine', () => must(path.join(this.resources, 'postgres', 'bin', this.win ? 'postgres.exe' : 'postgres'))),
      await item('Camera helper', (): VerificationItem | void => {
        const dir = path.join(this.resources, 'camera-helper');
        if (!existsSync(dir)) return { label: 'Camera helper', status: 'INFO', detail: 'Not part of this package' };
      }),
    ];

    const database: VerificationItem[] = [await item('Database service', async () => {
      if (!(await this.db().isRunning())) throw new Error(`Not running; see ${this.db().logFile}`);
      return 'Running';
    })];
    try {
      // The PostgreSQL client of the installed service: the same one NxGen itself connects with.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { Client } = require(require.resolve('pg', { paths: [path.join(this.resources, 'server')] })) as { Client: new (c: { connectionString: string; connectionTimeoutMillis: number }) => { connect(): Promise<void>; query(sql: string): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> } };
      const client = new Client({ connectionString: this.databaseUrl ?? '', connectionTimeoutMillis: 15_000 });
      await client.connect();
      try {
        const v = await client.query("SELECT current_setting('server_version') AS v");
        database.push({ label: 'Database connection', status: 'PASS', detail: `PostgreSQL ${String(v.rows[0].v)}` });
        database.push(
          await item('Schema version', async () => {
            const where = await client.query("SELECT table_schema AS s FROM information_schema.tables WHERE table_name = 'schema_migrations' LIMIT 1");
            if (!where.rows.length) throw new Error('The schema has not been applied');
            const schema = String(where.rows[0].s).replace(/[^a-z0-9_]/gi, '');
            const applied = await client.query(`SELECT count(*)::int AS n, max(version) AS latest FROM ${schema}.schema_migrations`);
            const expected = readdirSync(path.join(this.resources, 'server', 'dist', 'database', 'migrations')).filter((f) => f.endsWith('.sql')).length;
            const n = Number(applied.rows[0].n);
            if (n < expected) throw new Error(`${n} of ${expected} migrations applied`);
            return `${n} migrations applied (latest ${String(applied.rows[0].latest)})`;
          }),
          await item('Read / write test', async () => {
            await client.query('CREATE TEMP TABLE nx_install_probe (v integer)');
            await client.query('INSERT INTO nx_install_probe VALUES (42)');
            const r = await client.query('SELECT v FROM nx_install_probe');
            await client.query('DROP TABLE nx_install_probe');
            if (Number(r.rows[0]?.v) !== 42) throw new Error('The value read back differs from the value written');
            return 'Temporary table written and read back';
          }),
        );
      } finally {
        await client.end();
      }
    } catch (err) {
      database.push({ label: 'Database connection', status: 'FAIL', detail: err instanceof Error ? err.message : String(err) });
    }

    const security: VerificationItem[] = [
      await item('Database listens on this computer only', () => {
        const conf = readFileSync(path.join(this.db().dataDir, 'postgresql.conf'), 'utf8');
        if (!/^listen_addresses = '127\.0\.0\.1'/m.test(conf)) throw new Error('postgresql.conf does not restrict listen_addresses to 127.0.0.1');
        return '127.0.0.1:47811, password (scram-sha-256)';
      }),
      await item('Database credentials', () => must(path.join(this.dataDir, 'database', 'credentials.json'))),
      await item('Data folder writable', () => {
        const probe = path.join(this.dataDir, `.nx-verify-${process.pid}`);
        writeFileSync(probe, 'ok');
        rmSync(probe);
        return this.dataDir;
      }),
      await item('Backup folder writable', () => {
        const probe = path.join(this.o.locations.backup, `.nx-verify-${process.pid}`);
        writeFileSync(probe, 'ok');
        rmSync(probe);
        return this.o.locations.backup;
      }),
      { label: 'Folder permissions', status: 'WARNING', detail: 'Every Windows user of this computer can modify the NxGen data folder (as with the standard setup). Restricting it needs NxGen to run as a Windows service; restrict Windows sign-in to laboratory staff until then.' },
    ];

    const report = this.installationReport();
    const services: VerificationItem[] = [
      await item('NxGen service answering', async () => {
        const status = await checkLicense(`http://127.0.0.1:${SERVICE_PORT}`, this.o.trustedKeys);
        if (status.kind === 'SERVICE_UNAVAILABLE') throw new Error(`No answer on 127.0.0.1:${SERVICE_PORT}; see ${this.serviceLog ?? 'the service log'}`);
        return `Licensing service: ${status.kind === 'VERIFIED' ? 'active' : status.kind === 'NOT_ACTIVE' ? 'waiting for activation' : `rejected (${status.errorCode})`}`;
      }),
      ...(report?.checks ?? []).map((c): VerificationItem => ({ label: c.label, status: c.status, ...(c.detail ? { detail: c.detail } : {}) })),
      ...(report ? [] : [{ label: 'Installation record', status: 'FAIL' as const, detail: 'installation-report.json was not written' }]),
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
}
