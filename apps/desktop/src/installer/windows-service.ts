/**
 * The NxGen Windows service and the folder permissions that go with it.
 *
 * One service, "NxGen", runs the built-in database and the NxGen service (resources\service\NxGenService.exe
 * starts service-host.js). It runs under its own Windows account, the virtual service account
 * "NT SERVICE\NxGen": no password to manage, and no other program runs as it. The controlled-data folders are
 * then open only to that account, SYSTEM and Administrators; a signed-in Windows user reaches the records
 * through NxGen (sign-in, roles, audit trail) and not through the file system.
 *
 * What is sent to sc.exe / icacls.exe is built by pure functions here so it is unit-tested without Windows.
 */
import { execFile } from 'child_process';
import { createHash } from 'crypto';
import * as path from 'path';
import { promisify } from 'util';

const run = promisify(execFile);

export const SERVICE_NAME = 'NxGen';
export const SERVICE_DISPLAY_NAME = 'NxGen Compliance Platform';
export const SERVICE_DESCRIPTION = 'Runs the NxGen database and the NxGen service on this computer (127.0.0.1 only). Stopping it closes NxGen for every user.';
export const SERVICE_ACCOUNT = `NT SERVICE\\${SERVICE_NAME}`;

const SID_SYSTEM = 'S-1-5-18';
const SID_ADMINISTRATORS = 'S-1-5-32-544';
const SID_USERS = 'S-1-5-32-545';
/** Groups an ordinary signed-in user belongs to: none of them may reach the records. */
const BROAD_SIDS: Record<string, string> = {
  'S-1-1-0': 'Everyone',
  'S-1-5-11': 'Authenticated Users',
  'S-1-5-32-545': 'Users',
  'S-1-5-4': 'Interactive users',
  'S-1-5-32-546': 'Guests',
};
/** The same groups as SDDL writes them. */
const BROAD_SDDL: Record<string, string> = { WD: 'Everyone', AU: 'Authenticated Users', BU: 'Users', IU: 'Interactive users', BG: 'Guests', ...BROAD_SIDS };

/** File rights that change something: write, append, delete, change permissions or owner, and the generic forms. */
const WRITE_BITS = 0x2 | 0x4 | 0x40 | 0x10000 | 0x40000 | 0x80000 | 0x40000000 | 0x10000000;
const WRITE_RIGHTS = new Set(['FA', 'GA', 'GW', 'FW', 'DC', 'LC', 'DT', 'SD', 'WD', 'WO']);

/**
 * The SID Windows gives a service's own account: S-1-5-80 followed by the SHA-1 of the upper-cased service
 * name (UTF-16LE) as five little-endian 32-bit numbers. Used with icacls so nothing depends on name lookup.
 */
export function serviceSid(name: string = SERVICE_NAME): string {
  const hash = createHash('sha1').update(Buffer.from(name.toUpperCase(), 'utf16le')).digest();
  const parts = [0, 4, 8, 12, 16].map((offset) => hash.readUInt32LE(offset));
  return `S-1-5-80-${parts.join('-')}`;
}

/** The wrapper's command line as Windows stores it: quoted, so a space in the path cannot be misread. */
export const serviceBinPath = (wrapperExe: string) => `"${wrapperExe}"`;

export const wrapperPath = (resourcesDir: string) => path.join(resourcesDir, 'service', 'NxGenService.exe');
export const hostScriptPath = (resourcesDir: string) => path.join(resourcesDir, 'service-host', 'service-host.js');

/**
 * Who may do what with the service. Administrators and SYSTEM: everything. A signed-in user may ask for its
 * state and start it (NxGen does that when it finds the service stopped), but not stop or change it.
 */
export const SERVICE_SDDL = 'D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)(A;;CCLCSWRPLOCRRC;;;IU)(A;;CCLCSWLOCRRC;;;SU)';

/** sc.exe arguments that register (or, when it exists, re-point) the service. */
export function registerCommands(wrapperExe: string, exists: boolean): string[][] {
  const settings = ['binPath=', serviceBinPath(wrapperExe), 'obj=', SERVICE_ACCOUNT, 'start=', 'auto', 'DisplayName=', SERVICE_DISPLAY_NAME];
  return [
    exists ? ['config', SERVICE_NAME, ...settings] : ['create', SERVICE_NAME, ...settings, 'type=', 'own'],
    ['description', SERVICE_NAME, SERVICE_DESCRIPTION],
    // Restarted by Windows if it ever ends by itself: after 5 s, 15 s, then every minute.
    ['failure', SERVICE_NAME, 'reset=', '86400', 'actions=', 'restart/5000/restart/15000/restart/60000'],
  ];
}

export interface AclTargets {
  /** C:\ProgramData\NxGen: install.json and the installer's logs are here whatever the data folder is. */
  programDataDir: string;
  data: string;
  backup: string;
}

const same = (a: string, b: string) => path.win32.normalize(a).replace(/\\+$/, '').toLowerCase() === path.win32.normalize(b).replace(/\\+$/, '').toLowerCase();

/** The folders whose permissions are replaced (each once). */
export function protectedFolders(t: AclTargets): string[] {
  const out: string[] = [];
  for (const dir of [t.programDataDir, t.data, t.backup]) if (!out.some((d) => same(d, dir))) out.push(dir);
  return out;
}

/** The log folders a signed-in user may read (never write): what support asks for when NxGen does not start. */
export function readableLogFolders(t: AclTargets): string[] {
  const out = [path.win32.join(t.programDataDir, 'logs')];
  const dataLogs = path.win32.join(t.data, 'logs');
  if (!same(out[0], dataLogs)) out.push(dataLogs);
  return out;
}

/**
 * icacls.exe arguments, in order. Each protected folder stops inheriting from its parent and is given to
 * SYSTEM, Administrators and the NxGen service account only; grants made to the Users group by an earlier
 * setup are removed from the folder and everything in it. Users keep "read" on the top folder itself (not its
 * contents) and on the log folders.
 */
export function aclCommands(t: AclTargets, sid: string = serviceSid()): string[][] {
  const commands: string[][] = [];
  for (const dir of protectedFolders(t)) {
    commands.push([dir, '/inheritance:r', '/grant:r', `*${SID_SYSTEM}:(OI)(CI)F`, `*${SID_ADMINISTRATORS}:(OI)(CI)F`, `*${sid}:(OI)(CI)M`, '/C', '/Q']);
    commands.push([dir, '/remove:g', ...Object.keys(BROAD_SIDS).map((s) => `*${s}`), '/T', '/C', '/Q']);
  }
  // This folder only (no inheritance flags): enough to open install.json, nothing below it.
  commands.push([t.programDataDir, '/grant', `*${SID_USERS}:(RX)`, '/C', '/Q']);
  for (const logs of readableLogFolders(t)) commands.push([logs, '/grant:r', `*${SID_USERS}:(OI)(CI)RX`, '/C', '/Q']);
  return commands;
}

/** install.json: NxGen, started by a signed-in user, reads from it where the installation is. */
export const readableFileCommand = (file: string): string[] => [file, '/grant:r', `*${SID_USERS}:R`, '/C', '/Q'];

/**
 * The groups of ordinary users that a folder's permissions (as SDDL) let in, e.g. ["Users (modify)"].
 * Empty when only SYSTEM, Administrators and named accounts have access.
 */
export function broadAccess(sddl: string): string[] {
  const dacl = /D:([^()]*)((?:\([^)]*\))*)/.exec(sddl.replace(/^.*?(?=D:)/, ''));
  if (!dacl) return [];
  const found: string[] = [];
  for (const ace of dacl[2].match(/\(([^)]*)\)/g) ?? []) {
    const [type, flags, rights, , , trustee] = ace.slice(1, -1).split(';');
    if (type !== 'A' || !BROAD_SDDL[trustee]) continue;
    // "Inherit only" entries do not apply to the folder itself; they are reported for what is inside it.
    const write = /^0x/i.test(rights) ? (Number(rights) & WRITE_BITS) !== 0 : (rights.match(/../g) ?? []).some((r) => WRITE_RIGHTS.has(r));
    found.push(`${BROAD_SDDL[trustee]} (${write ? 'modify' : 'read'}${flags.includes('IO') ? ', contents' : ''})`);
  }
  return [...new Set(found)];
}

export interface ServiceInfo {
  exists: boolean;
  /** RUNNING, STOPPED, START_PENDING, STOP_PENDING …; null when it does not exist. */
  state: string | null;
  account: string | null;
  startType: string | null;
  binPath: string | null;
}

/** Reads "sc query" and "sc qc" output (the field names are the same in every Windows language). */
export function parseService(query: string | null, config: string | null): ServiceInfo {
  if (query === null) return { exists: false, state: null, account: null, startType: null, binPath: null };
  const field = (text: string | null, name: string) => (text ? new RegExp(`^\\s*${name}\\s*:\\s*(.*)$`, 'm').exec(text)?.[1]?.trim() ?? null : null);
  const word = (v: string | null) => (v ? /^\d+\s+(\S+)/.exec(v)?.[1] ?? v : null);
  return { exists: true, state: word(field(query, 'STATE')), account: field(config, 'SERVICE_START_NAME'), startType: word(field(config, 'START_TYPE')), binPath: field(config, 'BINARY_PATH_NAME') };
}

const sc = (args: string[]) => run('sc.exe', args, { windowsHide: true, timeout: 60_000 });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function queryService(): Promise<ServiceInfo> {
  let query: string;
  try {
    query = (await sc(['query', SERVICE_NAME])).stdout;
  } catch {
    return parseService(null, null); // 1060: no such service
  }
  const config = await sc(['qc', SERVICE_NAME]).then((r) => r.stdout, () => null);
  return parseService(query, config);
}

const failure = (err: unknown) => {
  const e = err as { stdout?: string; stderr?: string; message: string };
  return (e.stdout || e.stderr || e.message).trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' ');
};

/** Registers the service (stopped). Returns notes about optional settings Windows refused. */
export async function registerService(wrapperExe: string): Promise<string[]> {
  const notes: string[] = [];
  const existing = await queryService();
  const [main, ...extras] = registerCommands(wrapperExe, existing.exists);
  try {
    await sc(main);
  } catch (first) {
    // Some Windows builds want the account set in a second step: register it plainly, then give it the account.
    const at = main.indexOf('obj=');
    const plain = [...main.slice(0, at), ...main.slice(at + 2)];
    try {
      if (!(await queryService()).exists) await sc(plain);
      await sc(['config', SERVICE_NAME, 'obj=', SERVICE_ACCOUNT]).catch(() => sc(['config', SERVICE_NAME, 'obj=', SERVICE_ACCOUNT, 'password=', '']));
      notes.push(`the account was set in a second step (${failure(first)})`);
    } catch (err) {
      // Never leave a service behind that would run as SYSTEM.
      if (!existing.exists) await sc(['delete', SERVICE_NAME]).catch(() => undefined);
      throw new Error(`Windows did not register the NxGen service under ${SERVICE_ACCOUNT}: ${failure(err)}`);
    }
  }
  for (const args of [...extras, ['sdset', SERVICE_NAME, SERVICE_SDDL]])
    await sc(args).catch((err) => notes.push(`sc ${args[0]} was refused (${failure(err)})`));
  return notes;
}

/** Asks Windows to start the service; it is not waited for here. */
export async function startWindowsService(): Promise<void> {
  const info = await queryService();
  if (!info.exists) throw new Error('The NxGen Windows service is not registered');
  if (info.state === 'RUNNING' || info.state === 'START_PENDING') return;
  try {
    await sc(['start', SERVICE_NAME]);
  } catch (err) {
    throw new Error(`Windows did not start the NxGen service: ${failure(err)}`);
  }
}

/** Stops the service and waits until Windows reports it stopped. False when it is still running afterwards. */
export async function stopWindowsService(timeoutMs = 150_000): Promise<boolean> {
  let info = await queryService();
  if (!info.exists || info.state === 'STOPPED') return true;
  await sc(['stop', SERVICE_NAME]).catch(() => undefined);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(1000);
    info = await queryService();
    if (!info.exists || info.state === 'STOPPED') return true;
  }
  return false;
}

export async function deleteService(): Promise<void> {
  if (!(await queryService()).exists) return;
  await stopWindowsService(60_000);
  await sc(['delete', SERVICE_NAME]).catch(() => undefined);
}

/** A folder's permissions as SDDL (PowerShell Get-Acl); null when they cannot be read. */
export async function folderSddl(dir: string): Promise<{ sddl: string } | { error: string }> {
  try {
    // With -Command, PowerShell joins further arguments into the command text ($args stays empty),
    // so the path travels in an environment variable.
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '(Get-Acl -LiteralPath $env:NXGEN_ACL_PATH).Sddl'], {
      windowsHide: true,
      timeout: 60_000,
      env: { ...process.env, NXGEN_ACL_PATH: dir },
    });
    const sddl = stdout.trim();
    return sddl ? { sddl } : { error: 'Windows returned no permissions' };
  } catch (err) {
    return { error: failure(err) };
  }
}

export async function applyAcl(commands: string[][], log: (line: string) => void): Promise<void> {
  for (const args of commands) {
    try {
      await run('icacls.exe', args, { windowsHide: true, timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024 });
    } catch (err) {
      // The first command of a folder decides who has access: it must not fail quietly.
      if (args.includes('/inheritance:r')) throw new Error(`Windows did not apply the permissions of ${args[0]}: ${failure(err)}`);
      log(`  icacls ${args.slice(0, 2).join(' ')}: ${failure(err)}`);
    }
  }
}
