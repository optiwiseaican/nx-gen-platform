/**
 * The Host for the computer the installer runs on. Windows facts come from one PowerShell script run
 * once (registry, WMI, w32tm, powercfg) so the scan does not start a dozen processes; macOS and Linux
 * (development previews) answer from Node's os module and report the rest as unknown.
 */
import { execFile } from 'child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import type { ComponentInfo, CpuInfo, Host, OsInfo, PortInfo, PowerInfo, SecurityInfo, SerialAdapter, TimeInfo, VolumeInfo } from './host';
import type { ExistingInstallation } from './types';

const run = promisify(execFile);

interface WindowsFacts {
  displayVersion: string | null;
  productName: string | null;
  elevated: boolean;
  pendingRestart: boolean;
  timeSource: string | null;
  timeSynchronized: boolean | null;
  timeOffsetSeconds: number | null;
  sleepOnAcMinutes: number | null;
  antivirus: { name: string; enabled: boolean | null }[];
  firewallEnabled: boolean | null;
  vcRuntime: { installed: boolean; version: string | null };
  idsPeak: { installed: boolean; version: string | null; name: string | null };
  nxgen: { installLocation: string | null; version: string | null; key: string | null } | null;
}

/** One script, one process: every fact the checks need from Windows, as JSON. */
const WINDOWS_FACTS_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$cv = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$elevated = (New-Object Security.Principal.WindowsPrincipal $id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$pending = (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending') -or (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired') -or ((Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager').PendingFileRenameOperations -ne $null)
$w32 = (w32tm /query /status 2>$null) -join [char]10
$src = $null; $sync = $null; $offset = $null
if ($w32 -match 'Source:\s*(.+)') { $src = $Matches[1].Trim() }
if ($w32 -match 'Phase Offset:\s*(-?[\d\.]+)s') { $offset = [double]$Matches[1] }
if ($w32) { $sync = ($src -ne $null) -and ($src -notmatch 'Local CMOS Clock|Free-running') }
$pc = (powercfg /query SCHEME_CURRENT SUB_SLEEP STANDBYIDLE 2>$null) -join [char]10
$sleep = $null
if ($pc -match 'Current AC Power Setting Index:\s*0x([0-9a-fA-F]+)') { $sleep = [int]([Convert]::ToInt32($Matches[1], 16) / 60) }
$av = @()
Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntiVirusProduct | ForEach-Object {
  $state = $_.productState
  $enabled = $null
  if ($state -ne $null) { $enabled = ((($state -shr 12) -band 0xF) -eq 1) }
  $av += @{ name = $_.displayName; enabled = $enabled }
}
$fw = $null
$profiles = Get-NetFirewallProfile
if ($profiles) { $fw = ($profiles | Where-Object { $_.Enabled -eq $true }).Count -gt 0 }
$vc = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64'
$vcInfo = @{ installed = ($vc -ne $null -and $vc.Installed -eq 1); version = $vc.Version }
$uninst = @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*') | ForEach-Object { Get-ItemProperty $_ }
# IDS peak registers several entries (the SDK itself, and components with their own version numbers).
# The SDK is the one named just "IDS peak <version>"; failing that, the entry with the highest version.
$ids = @($uninst | Where-Object { $_.DisplayName -like 'IDS peak*' }) | Sort-Object @{ Expression = { if ($_.DisplayName -match '^IDS peak(\s+v?[\d\.]+)?(\s+\(.*\))?\s*$') { 0 } else { 1 } } }, @{ Expression = { $v = [version]'0.0'; [void][version]::TryParse(($_.DisplayVersion -replace '[^\d\.].*$', ''), [ref]$v); $v }; Descending = $true } | Select-Object -First 1
$idsInfo = @{ installed = ($ids -ne $null); version = $ids.DisplayVersion; name = $ids.DisplayName }
$nx = $uninst | Where-Object { $_.DisplayName -eq 'NxGen' -or $_.DisplayName -like 'NxGen *' } | Select-Object -First 1
$nxInfo = $null
if ($nx) { $nxInfo = @{ installLocation = $nx.InstallLocation; version = $nx.DisplayVersion; key = ($nx.PSPath -replace '^.*::', '' -replace '^HKEY_LOCAL_MACHINE', 'HKLM') } }
@{
  displayVersion = $cv.DisplayVersion; productName = $cv.ProductName; elevated = $elevated; pendingRestart = [bool]$pending
  timeSource = $src; timeSynchronized = $sync; timeOffsetSeconds = $offset; sleepOnAcMinutes = $sleep
  antivirus = $av; firewallEnabled = $fw; vcRuntime = $vcInfo; idsPeak = $idsInfo; nxgen = $nxInfo
} | ConvertTo-Json -Depth 4 -Compress
`;

const WINDOWS_VOLUME_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$letter = $env:NXGEN_ARG0
$v = Get-Volume -DriveLetter $letter
$d = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$($letter):'"
@{ fileSystem = $v.FileSystem; driveType = $v.DriveType; free = $v.SizeRemaining; size = $v.Size; logicalType = $d.DriveType } | ConvertTo-Json -Compress
`;

async function powershell(script: string, args: string[] = []): Promise<string> {
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
    timeout: 60_000,
    // With -Command, PowerShell does not fill $args: a script reads its arguments as $env:NXGEN_ARG0, 1, …
    env: { ...process.env, ...Object.fromEntries(args.map((a, n) => [`NXGEN_ARG${n}`, a])) },
  });
  return stdout;
}

export interface RealHostOptions {
  /** Where the package being installed lives (null in development). */
  packageDir: string | null;
  /** Folders to look for serialport in (packaged: the service's node_modules; development: the repository's). */
  moduleDirs: string[];
  /** The machine folder of an existing installation to look at (Windows: C:\ProgramData\NxGen). */
  machineDir: string;
}

export function createRealHost(options: RealHostOptions): Host {
  const platform = process.platform;
  let facts: Promise<WindowsFacts | null> | null = null;
  const windowsFacts = () => {
    if (!facts) facts = platform === 'win32' ? powershell(WINDOWS_FACTS_SCRIPT).then((out) => JSON.parse(out) as WindowsFacts).catch(() => null) : Promise.resolve(null);
    return facts;
  };

  return {
    platform,
    async os(): Promise<OsInfo> {
      const f = await windowsFacts();
      const bits = os.arch() === 'ia32' || os.arch() === 'arm' ? 32 : 64;
      if (platform === 'win32') {
        const build = Number(os.release().split('.')[2]) || null;
        return { name: windowsName(f?.productName ?? os.version(), build), version: f?.displayVersion ?? '', build, arch: os.arch(), bits };
      }
      return { name: platform === 'darwin' ? 'macOS' : os.version(), version: platform === 'darwin' ? await macVersion() : os.release(), build: null, arch: os.arch(), bits };
    },
    async cpu(): Promise<CpuInfo> {
      const cpus = os.cpus();
      return { model: (cpus[0]?.model ?? 'Unknown processor').replace(/\s+/g, ' ').trim(), logicalCores: cpus.length, arch: os.arch() };
    },
    async memory() {
      return { totalBytes: os.totalmem() };
    },
    async elevated() {
      if (platform === 'win32') return (await windowsFacts())?.elevated ?? null;
      return typeof process.getuid === 'function' ? process.getuid() === 0 : null;
    },
    async pendingRestart() {
      return (await windowsFacts())?.pendingRestart ?? null;
    },
    async time(): Promise<TimeInfo> {
      const f = await windowsFacts();
      if (!f) return { synchronized: null, source: null, offsetSeconds: null };
      return { synchronized: f.timeSynchronized, source: f.timeSource, offsetSeconds: f.timeOffsetSeconds };
    },
    async power(): Promise<PowerInfo> {
      return { sleepOnAcMinutes: (await windowsFacts())?.sleepOnAcMinutes ?? null };
    },
    async security(): Promise<SecurityInfo> {
      const f = await windowsFacts();
      if (!f) return { antivirus: [], firewallEnabled: null, endpointProtection: [] };
      return { antivirus: f.antivirus ?? [], firewallEnabled: f.firewallEnabled, endpointProtection: [] };
    },
    async port(port: number): Promise<PortInfo> {
      const free = await new Promise<boolean>((resolve) => {
        const srv = net.createServer();
        srv.once('error', () => resolve(false));
        srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
      });
      return { free, owner: free ? null : await portOwner(port, platform) };
    },
    async serialAdapters(): Promise<SerialAdapter[]> {
      const sp = loadSerialport(options.moduleDirs);
      if (!sp) return [];
      try {
        const ports: { path: string; manufacturer?: string; vendorId?: string; productId?: string }[] = await sp.SerialPort.list();
        return ports
          .filter((p) => p.vendorId && !/^\/dev\/ttyS\d+$/.test(p.path))
          .map((p) => ({ path: p.path, description: p.manufacturer?.trim() || `USB serial device ${p.vendorId}:${p.productId}` }));
      } catch {
        return [];
      }
    },
    async idsPeak(): Promise<ComponentInfo> {
      const f = await windowsFacts();
      return f ? { installed: f.idsPeak.installed, version: f.idsPeak.version, name: idsPeakName(f.idsPeak.name, f.idsPeak.version) } : { installed: false, version: null };
    },
    async vcRuntime(): Promise<ComponentInfo> {
      const f = await windowsFacts();
      return f ? { installed: f.vcRuntime.installed, version: f.vcRuntime.version } : { installed: null, version: null };
    },
    async idsPeakBundled() {
      return !!options.packageDir && existsSync(path.join(options.packageDir, 'resources', 'ids-peak'));
    },
    async existingNxGen(): Promise<ExistingInstallation | null> {
      const f = await windowsFacts();
      const dataDir = options.machineDir;
      const report = path.join(dataDir, 'data', 'platform', 'installation-report.json');
      const hasData = existsSync(path.join(dataDir, 'database')) || existsSync(report);
      let platformInstanceId: string | null = null;
      let reportVersion: string | null = null;
      if (existsSync(report)) {
        try {
          const r = JSON.parse(readFileSync(report, 'utf8')) as { platformInstanceId?: string; softwareVersion?: string };
          platformInstanceId = r.platformInstanceId ?? null;
          reportVersion = r.softwareVersion ?? null;
        } catch {
          /* unreadable report: treated as absent */
        }
      }
      const smart = existsSync(path.join(dataDir, 'install.json'));
      if (f?.nxgen) {
        return { version: f.nxgen.version ?? reportVersion, installDir: f.nxgen.installLocation, dataDir, installedBy: smart ? 'SMART_INSTALLER' : 'STANDARD_SETUP', platformInstanceId, registryKey: f.nxgen.key ?? null, dataOnly: false };
      }
      if (hasData) return { version: reportVersion, installDir: null, dataDir, installedBy: smart ? 'SMART_INSTALLER' : 'UNKNOWN', platformInstanceId, dataOnly: true };
      return null;
    },
    async volume(target: string): Promise<VolumeInfo | null> {
      if (platform === 'win32') return windowsVolume(target);
      const anchor = nearestExisting(target);
      if (!anchor) return null;
      try {
        const st = statfsSync(anchor);
        const root = anchor.startsWith('/Volumes/') ? `/Volumes/${anchor.split('/')[2]}` : '/';
        return { root, fileSystem: null, driveType: 'FIXED', freeBytes: Number(st.bavail) * Number(st.bsize), totalBytes: Number(st.blocks) * Number(st.bsize), writable: canWrite(anchor) };
      } catch {
        return null;
      }
    },
  };
}

/**
 * Windows 11 still calls itself "Windows 10" in the registry value everyone reads (ProductName); what tells
 * them apart is the build number: 22000 and above is Windows 11.
 */
export function windowsName(productName: string, build: number | null): string {
  return build !== null && build >= 22000 ? productName.replace(/Windows 10\b/, 'Windows 11') : productName;
}

/** The entry's name without the version it repeats: "IDS peak 2.20.0.0" + "2.20.0.0" → "IDS peak". */
export function idsPeakName(displayName: string | null, version: string | null): string | null {
  if (!displayName) return null;
  let name = displayName.trim();
  if (version && name.endsWith(version)) name = name.slice(0, -version.length).trim();
  return name.replace(/\s+v?[\d.]+$/, '').trim() || 'IDS peak';
}

async function macVersion(): Promise<string> {
  try {
    return (await run('sw_vers', ['-productVersion'])).stdout.trim();
  } catch {
    return os.release();
  }
}

async function portOwner(port: number, platform: NodeJS.Platform): Promise<string | null> {
  try {
    if (platform === 'win32') {
      const out = await powershell(`(Get-Process -Id (Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess -ErrorAction SilentlyContinue).ProcessName`);
      return out.trim() ? `${out.trim()}.exe` : null;
    }
    const { stdout } = await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN']);
    const line = stdout.split('\n')[1];
    return line ? line.split(/\s+/)[0] : null;
  } catch {
    return null;
  }
}

function loadSerialport(dirs: string[]): { SerialPort: { list(): Promise<{ path: string; manufacturer?: string; vendorId?: string; productId?: string }[]> } } | null {
  for (const dir of dirs) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      return require(require.resolve('serialport', { paths: [dir] }));
    } catch {
      /* try the next folder */
    }
  }
  return null;
}

function nearestExisting(target: string): string | null {
  let p = target;
  for (let i = 0; i < 64; i++) {
    if (existsSync(p)) return p;
    const parent = path.dirname(p);
    if (parent === p) return null;
    p = parent;
  }
  return null;
}

/** Whether we can create a file there; folders that do not exist yet are judged by their nearest parent. */
function canWrite(dir: string): boolean {
  const probe = path.join(dir, `.nxgen-write-${process.pid}-${Date.now()}`);
  try {
    writeFileSync(probe, 'ok');
    rmSync(probe);
    return true;
  } catch {
    return false;
  }
}

async function windowsVolume(target: string): Promise<VolumeInfo | null> {
  const m = /^([A-Za-z]):[\\/]/.exec(target);
  if (!m) return null;
  const letter = m[1].toUpperCase();
  const root = `${letter}:\\`;
  if (!existsSync(root)) return null;
  let fileSystem: string | null = null;
  let driveType: VolumeInfo['driveType'] = 'UNKNOWN';
  let freeBytes = 0;
  let totalBytes = 0;
  try {
    const v = JSON.parse(await powershell(WINDOWS_VOLUME_SCRIPT, [letter])) as { fileSystem?: string; driveType?: string; free?: number; size?: number; logicalType?: number };
    fileSystem = v.fileSystem ?? null;
    freeBytes = Number(v.free) || 0;
    totalBytes = Number(v.size) || 0;
    // Win32_LogicalDisk.DriveType: 2 removable, 3 fixed, 4 network; Get-Volume.DriveType is the name.
    const t = String(v.driveType ?? '').toLowerCase();
    driveType = v.logicalType === 4 || t === 'network' ? 'NETWORK' : v.logicalType === 2 || t === 'removable' ? 'REMOVABLE' : v.logicalType === 3 || t === 'fixed' ? 'FIXED' : 'UNKNOWN';
  } catch {
    try {
      const st = statfsSync(root);
      freeBytes = Number(st.bavail) * Number(st.bsize);
      totalBytes = Number(st.blocks) * Number(st.bsize);
    } catch {
      return null;
    }
  }
  const anchor = nearestExisting(target) ?? root;
  let writable = canWrite(anchor);
  if (!writable && !existsSync(target)) {
    // A folder we would create: try creating it (and remove it again) when its parent allows.
    try {
      mkdirSync(target, { recursive: true });
      writable = canWrite(target);
      rmSync(target, { recursive: true, force: true });
    } catch {
      writable = false;
    }
  }
  return { root, fileSystem, driveType, freeBytes, totalBytes, writable };
}
