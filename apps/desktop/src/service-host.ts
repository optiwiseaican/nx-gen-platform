/**
 * What the NxGen Windows service runs (resources\service\NxGenService.exe starts NxGen.exe as Node with
 * this script): the built-in database, the installation check, then the NxGen service — the same order the
 * NxGen window used when it started them itself. Under the service they run as the NxGen service account
 * and stay up whoever is signed in to Windows.
 *
 * It reports what it is doing in <data>\logs\service-state.json (read by the installer and by NxGen) and
 * writes <data>\logs\service-host.log. When its standard input closes (the wrapper does that when Windows
 * stops the service) it stops the NxGen service, then the database, and ends.
 *
 * No Electron here: this runs with ELECTRON_RUN_AS_NODE.
 */
import type { ChildProcess } from 'child_process';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'fs';
import * as path from 'path';
import { LocalDatabase } from '@crescent/local-postgres';
import { programDataDirectory, readInstallRecord, readServiceSettings, runSmartInstaller, SERVICE_ENV_FILE, serviceLogDirectory, ServiceOptions, ServicePhase, serviceStatePath, startService } from './service';

const SERVICE_PORT = 47810;

export interface HostOptions {
  resourcesPath: string;
  machineDir: string;
  localBuild: boolean;
  licensePortalUrl?: string;
  /** NxGen.exe (run as Node) — this process's own executable. */
  execPath: string;
  platform?: NodeJS.Platform;
}

export class ServiceHost {
  private database: LocalDatabase | null = null;
  private service: ChildProcess | null = null;
  private stopping: Promise<void> | null = null;
  private starting: Promise<unknown> | null = null;
  private readonly logFile: string;

  constructor(private readonly o: HostOptions, private readonly exit: (code: number) => void = (code) => process.exit(code)) {
    mkdirSync(serviceLogDirectory(o.machineDir), { recursive: true });
    this.logFile = path.join(serviceLogDirectory(o.machineDir), 'service-host.log');
  }

  log(line: string): void {
    try {
      appendFileSync(this.logFile, `${new Date().toISOString()} ${line}\n`);
    } catch {
      /* nowhere else to say it */
    }
  }

  private state(phase: ServicePhase, error?: string): void {
    this.log(error ? `${phase}: ${error}` : phase);
    try {
      writeFileSync(serviceStatePath(this.o.machineDir), `${JSON.stringify({ phase, at: new Date().toISOString(), pid: process.pid, ...(error ? { error } : {}) })}\n`);
    } catch (err) {
      this.log(`state not written: ${(err as Error).message}`);
    }
  }

  async run(): Promise<void> {
    const { machineDir, resourcesPath } = this.o;
    try {
      this.state('DATABASE');
      const binariesDir = path.join(resourcesPath, 'postgres');
      if (!LocalDatabase.available(binariesDir, this.o.platform)) throw new Error(`The built-in database is missing from ${binariesDir}`);
      this.database = new LocalDatabase({ binariesDir, dir: path.join(machineDir, 'database'), platform: this.o.platform });
      let databaseUrl: string;
      try {
        const starting = this.database.start();
        this.starting = starting;
        databaseUrl = await starting;
      } catch (err) {
        throw new Error(`${(err as Error).message} (details: ${this.database.logFile})`);
      }
      if (this.stopping) return;

      const settings = readServiceSettings([path.join(machineDir, SERVICE_ENV_FILE)]);
      const options: ServiceOptions = { resourcesPath, userDataPath: machineDir, port: SERVICE_PORT, localBuild: this.o.localBuild, machineDir, databaseUrl, licensePortalUrl: this.o.licensePortalUrl };

      this.state('PLATFORM');
      const checked = await runSmartInstaller(options, settings, this.o.execPath);
      for (const line of checked.output.trim().split(/\r?\n/)) if (line) this.log(`  ${line}`);
      if (!checked.ok) throw new Error(checked.output.trim().split(/\r?\n/).filter((l) => /FAIL|rror/.test(l)).join('; ') || 'The installation could not be verified');
      if (this.stopping) return;

      this.state('SERVICE');
      const started = startService(options, settings, this.o.execPath);
      this.service = started.child;
      started.child.on('error', (err) => this.fail(`The NxGen service could not be started: ${err.message}`));
      started.child.on('exit', (code) => {
        this.service = null;
        if (!this.stopping) this.fail(`The NxGen service ended by itself (exit ${code}); see ${started.logFile}`);
      });
      this.state('RUNNING');
    } catch (err) {
      this.fail(err instanceof Error ? err.message : String(err));
    }
  }

  /** Something went wrong: say so, stop what runs, and end with an error so Windows restarts the service. */
  private fail(message: string): void {
    if (this.stopping) return;
    this.state('FAILED', message);
    void this.stop(1, true);
  }

  /** The NxGen service first, then the database it was using. */
  stop(code = 0, failed = false): Promise<void> {
    if (!this.stopping)
      this.stopping = (async () => {
        // A database that is still starting is let finish, so that it can be stopped properly.
        await this.starting?.catch(() => undefined);
        const service = this.service;
        if (service) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 10_000);
            service.once('exit', () => {
              clearTimeout(t);
              resolve();
            });
            service.kill();
          });
        }
        await this.database?.stop(true).catch((err: Error) => this.log(`database stop: ${err.message}`));
        if (!failed) this.state('STOPPED');
        this.exit(code);
      })();
    return this.stopping;
  }
}

function main(): void {
  const env = process.env;
  const resourcesPath = env.NXGEN_RESOURCES || path.resolve(__dirname, '..');
  const machineDir = env.NXGEN_MACHINE_DIR || readInstallRecord(programDataDirectory(env))?.data;
  if (!machineDir || !existsSync(machineDir)) {
    // No installation record: there is no data folder to log into either.
    process.stderr.write('NxGen service: install.json does not name a data folder that exists\n');
    process.exit(2);
  }
  const host = new ServiceHost({ resourcesPath, machineDir, localBuild: process.env.NXGEN_LOCAL_BUILD === '1', licensePortalUrl: process.env.NXGEN_BUILD_PORTAL_URL || undefined, execPath: process.execPath });
  host.log(`NxGen service host started (pid ${process.pid}) from ${resourcesPath}; data ${machineDir}`);
  process.on('SIGTERM', () => void host.stop());
  process.on('SIGINT', () => void host.stop());
  process.on('uncaughtException', (err) => host.log(`uncaught: ${err.stack ?? err.message}`));
  // The wrapper (and the installer, off Windows) hold our standard input open; closing it means "stop".
  if (env.NXGEN_HOST_STOP === 'stdin') {
    process.stdin.on('end', () => void host.stop());
    process.stdin.on('close', () => void host.stop());
    process.stdin.on('error', () => void host.stop());
    process.stdin.resume();
  }
  void host.run();
}

if (require.main === module) main();
