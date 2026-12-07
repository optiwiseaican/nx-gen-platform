/**
 * The system scan (screen 5) and readiness summary (screen 6): the checks of docs/smart-installer-plan.md §3,
 * each a probe on the Host with PASS / WARNING / FAIL and a detail. Pure given a Host.
 */
import type { Host } from './host';
import { fmtBytes, GB } from './locations';
import type { CheckResult, CheckStatus, InstallerChoices, LocationReport, Prerequisite, ScanProgress, ScanResult } from './types';

export const SERVICE_PORT = 47810;
export const DATABASE_PORT = 47811;

/** Windows 10 22H2 is the oldest supported release; Windows 11 starts at build 22000. */
const WIN10_22H2_BUILD = 19045;
const WIN11_BUILD = 22000;
const WIN10_FIRST_BUILD = 10240;

interface Probe {
  id: string;
  label: string;
  run: (host: Host, choices: InstallerChoices, locations: LocationReport) => Promise<CheckResult>;
}

const result = (p: Pick<Probe, 'id' | 'label'>, group: CheckResult['group'], status: CheckStatus, value: string, detail?: string, action?: CheckResult['action']): CheckResult => ({
  id: p.id,
  group,
  label: p.label,
  status,
  value,
  ...(detail ? { detail } : {}),
  ...(action ? { action } : {}),
});

const PROBES: Probe[] = [
  {
    id: 'OS',
    label: 'Operating System',
    async run(host) {
      const os = await host.os();
      const value = `${os.name} ${os.version} ${os.bits}-bit`.replace(/\s+/g, ' ').trim();
      if (host.platform !== 'win32') return result(this, 'SYSTEM', 'WARNING', value, 'NxGen installs on Windows 10 22H2 or Windows 11; this is a development preview.');
      if (os.bits !== 64) return result(this, 'SYSTEM', 'FAIL', value, 'NxGen needs 64-bit Windows.');
      if (os.build !== null && os.build < WIN10_FIRST_BUILD) return result(this, 'SYSTEM', 'FAIL', value, 'Windows 10 22H2 or Windows 11 is required.');
      if (os.build !== null && os.build < WIN10_22H2_BUILD) return result(this, 'SYSTEM', 'WARNING', value, 'Older than Windows 10 22H2: no longer serviced by Microsoft. Update Windows before validation.');
      return result(this, 'SYSTEM', 'PASS', value, os.build !== null && os.build >= WIN11_BUILD ? undefined : 'Windows 10 22H2 or later.');
    },
  },
  {
    id: 'CPU',
    label: 'Processor',
    async run(host) {
      const cpu = await host.cpu();
      const value = `${cpu.model} (${cpu.logicalCores} logical cores)`;
      if (cpu.arch !== 'x64' && host.platform === 'win32') return result(this, 'SYSTEM', 'FAIL', value, `NxGen is built for x64 processors; this is ${cpu.arch}.`);
      if (cpu.logicalCores < 2) return result(this, 'SYSTEM', 'FAIL', value, 'At least 2 cores are needed.');
      if (cpu.logicalCores < 4) return result(this, 'SYSTEM', 'WARNING', value, '4 or more cores are recommended: the database, the service and the screens share this processor.');
      return result(this, 'SYSTEM', 'PASS', value);
    },
  },
  {
    id: 'MEMORY',
    label: 'Memory',
    async run(host) {
      const { totalBytes } = await host.memory();
      const value = `${Math.round(totalBytes / GB)} GB`;
      if (totalBytes < 4 * GB - 256 * 1024 ** 2) return result(this, 'SYSTEM', 'FAIL', value, 'At least 4 GB of memory is needed.');
      if (totalBytes < 8 * GB - 256 * 1024 ** 2) return result(this, 'SYSTEM', 'WARNING', value, '8 GB or more is recommended.');
      return result(this, 'SYSTEM', 'PASS', value);
    },
  },
  {
    id: 'STORAGE_APP',
    label: 'Application Storage',
    async run(_host, _choices, locations) {
      return fromLocation(this, locations, 'application');
    },
  },
  {
    id: 'STORAGE_DATA',
    label: 'Data Storage',
    async run(_host, _choices, locations) {
      return fromLocation(this, locations, 'data');
    },
  },
  {
    id: 'STORAGE_BACKUP',
    label: 'Backup Storage',
    async run(_host, _choices, locations) {
      return fromLocation(this, locations, 'backup');
    },
  },
  {
    id: 'ADMIN',
    label: 'Administrator Rights',
    async run(host) {
      const elevated = await host.elevated();
      if (elevated === null) return result(this, 'SECURITY', 'WARNING', 'Unknown', 'Could not tell whether the installer runs with administrator rights.');
      if (!elevated) return result(this, 'SECURITY', 'FAIL', 'Not elevated', 'Right-click the installer and choose "Run as administrator".');
      return result(this, 'SECURITY', 'PASS', 'Elevated');
    },
  },
  {
    id: 'FIREWALL',
    label: 'Windows Firewall',
    async run(host) {
      const sec = await host.security();
      if (sec.firewallEnabled === null) return result(this, 'SECURITY', 'INFO', 'Unknown', 'NxGen listens on this computer only (127.0.0.1) and needs no firewall rule.');
      if (!sec.firewallEnabled) return result(this, 'SECURITY', 'WARNING', 'Off', 'The firewall is off. NxGen does not change it; your IT policy may require it on.');
      return result(this, 'SECURITY', 'PASS', 'On', 'NxGen listens on this computer only and needs no firewall rule.');
    },
  },
  {
    id: 'ENDPOINT',
    label: 'Endpoint Protection',
    async run(host) {
      const sec = await host.security();
      const names = [...sec.antivirus.map((a) => a.name), ...sec.endpointProtection].filter((n, i, a) => a.indexOf(n) === i);
      if (!names.length) return result(this, 'SECURITY', 'INFO', 'None reported', 'No antivirus or endpoint protection reported itself to Windows.');
      const off = sec.antivirus.filter((a) => a.enabled === false).map((a) => a.name);
      if (off.length) return result(this, 'SECURITY', 'WARNING', names.join(', '), `${off.join(', ')} is turned off. NxGen never changes antivirus settings.`);
      return result(this, 'SECURITY', 'PASS', names.join(', '), 'Recorded in the Security Baseline report; if NxGen files are quarantined, add the NxGen folders to its exclusions.');
    },
  },
  {
    id: 'PORTS',
    label: 'Network Ports',
    async run(host, choices) {
      const svc = await host.port(SERVICE_PORT);
      const db = await host.port(DATABASE_PORT);
      // An installed NxGen runs as a Windows service, so its own ports are in use: the upgrade stops it first.
      const existing = choices.installationType === 'NEW' ? null : await host.existingNxGen();
      const own = (p: typeof svc) => p.free || /^(nxgen|postgres)(\.exe)?$/i.test(p.owner ?? '');
      if (existing && !existing.dataOnly && (!svc.free || !db.free) && own(svc) && own(db))
        return result(this, 'ENVIRONMENT', 'PASS', 'In use by the installed NxGen', 'The installed NxGen is stopped before anything is changed, and started again afterwards.');
      const busy = [
        ...(svc.free ? [] : [`${SERVICE_PORT} (NxGen service)${svc.owner ? ` used by ${svc.owner}` : ''}`]),
        ...(db.free ? [] : [`${DATABASE_PORT} (NxGen database)${db.owner ? ` used by ${db.owner}` : ''}`]),
      ];
      if (busy.length) return result(this, 'ENVIRONMENT', 'FAIL', busy.join('; '), 'Another program is using a port NxGen needs on 127.0.0.1. Stop it, or uninstall an older NxGen first.');
      return result(this, 'ENVIRONMENT', 'PASS', `${SERVICE_PORT}, ${DATABASE_PORT} free`, 'Local ports only; nothing is opened to the network.');
    },
  },
  {
    id: 'RESTART',
    label: 'Pending Restart',
    async run(host) {
      const pending = await host.pendingRestart();
      if (pending === null) return result(this, 'ENVIRONMENT', 'INFO', 'Unknown');
      if (pending) return result(this, 'ENVIRONMENT', 'WARNING', 'Restart pending', 'Windows is waiting for a restart (updates). Restart before installing so the installation is verified on a settled system.');
      return result(this, 'ENVIRONMENT', 'PASS', 'None');
    },
  },
  {
    id: 'TIME',
    label: 'System Time',
    async run(host) {
      const t = await host.time();
      const src = t.source ? ` (${t.source})` : '';
      if (t.synchronized === null) return result(this, 'ENVIRONMENT', 'INFO', 'Unknown', 'Audit trail timestamps come from this clock; keep it synchronised.');
      if (t.offsetSeconds !== null && Math.abs(t.offsetSeconds) > 60) return result(this, 'ENVIRONMENT', 'WARNING', `Off by ${Math.round(t.offsetSeconds)} s${src}`, 'Audit trail timestamps come from this clock. Synchronise it before validation.');
      if (!t.synchronized) return result(this, 'ENVIRONMENT', 'WARNING', `Not synchronised${src}`, 'Audit trail timestamps come from this clock. Turn on time synchronisation (Windows Time / domain) before validation.');
      return result(this, 'ENVIRONMENT', 'PASS', `Synchronised${src}`);
    },
  },
  {
    id: 'POWER',
    label: 'Power Configuration',
    async run(host) {
      const p = await host.power();
      if (p.sleepOnAcMinutes === null) return result(this, 'ENVIRONMENT', 'INFO', 'Unknown');
      if (p.sleepOnAcMinutes > 0) return result(this, 'ENVIRONMENT', 'WARNING', `Sleeps after ${p.sleepOnAcMinutes} min on mains power`, 'While the computer sleeps, meters and the USB dongle are not read. Set sleep to Never for a workstation that logs readings.');
      return result(this, 'ENVIRONMENT', 'PASS', 'Never sleeps on mains power');
    },
  },
  {
    id: 'SERIAL',
    label: 'Instrument Adapters',
    async run(host) {
      const adapters = await host.serialAdapters();
      if (!adapters.length) return result(this, 'ENVIRONMENT', 'INFO', 'No USB-to-UART adapter plugged in', 'The USB dongle can be connected after installation; NxGen finds it automatically.');
      return result(this, 'ENVIRONMENT', 'PASS', adapters.map((a) => `${a.description} on ${a.path}`).join(', '));
    },
  },
  {
    id: 'VC_RUNTIME',
    label: 'Microsoft Visual C++ Runtime',
    async run(host) {
      const vc = await host.vcRuntime();
      if (host.platform !== 'win32') return result(this, 'SOFTWARE', 'INFO', 'Not needed on this platform');
      if (vc.installed) return result(this, 'SOFTWARE', 'PASS', `Installed${vc.version ? ` (${vc.version})` : ''}`, undefined, 'ALREADY_INSTALLED');
      if (vc.installed === null) return result(this, 'SOFTWARE', 'INFO', 'Unknown', 'The built-in database needs the Microsoft Visual C++ 2015–2022 runtime (x64).');
      // Not carried in the package: say so instead of promising to install it.
      return result(this, 'SOFTWARE', 'WARNING', 'Not installed', 'The built-in database needs the Microsoft Visual C++ 2015–2022 runtime (x64), which this package does not carry. Install vc_redist.x64.exe from Microsoft first; without it the database step can fail.');
    },
  },
  {
    id: 'DATABASE_ENGINE',
    label: 'NxGen Database Engine',
    async run(host, choices) {
      const existing = await host.existingNxGen();
      if (choices.installationType !== 'NEW' && existing && !existing.dataOnly) return result(this, 'SOFTWARE', 'PASS', 'Installed (PostgreSQL 16, built in)', 'The existing database is kept; its schema is updated if needed.', 'ALREADY_INSTALLED');
      return result(this, 'SOFTWARE', 'PASS', 'Not installed', 'PostgreSQL 16, included in the package, listening on 127.0.0.1 only.', 'WILL_INSTALL');
    },
  },
  {
    id: 'CAMERA',
    label: 'IDS Camera Software',
    async run(host, choices) {
      const ids = await host.idsPeak();
      const bundled = await host.idsPeakBundled();
      if (ids.installed) return result(this, 'SOFTWARE', 'PASS', `Installed${ids.version ? ` (${ids.name ?? 'IDS peak'} ${ids.version})` : ''}`, 'Used by the TLC lamp box camera.', 'ALREADY_INSTALLED');
      if (!choices.installCamera) return result(this, 'SOFTWARE', 'INFO', 'Not installed', 'Only needed for the TLC lamp box camera; can be added later.');
      if (bundled) return result(this, 'SOFTWARE', 'PASS', 'Not installed', 'IDS peak is included in the package and installed automatically.', 'WILL_INSTALL');
      return result(this, 'SOFTWARE', 'WARNING', 'Not installed', 'This package does not carry IDS peak. The TLC camera will not work until IDS peak is installed separately.');
    },
  },
  {
    id: 'EXISTING',
    label: 'Previous NxGen Installation',
    async run(host, choices) {
      const existing = await host.existingNxGen();
      if (!existing) {
        if (choices.installationType !== 'NEW') return result(this, 'SOFTWARE', 'FAIL', 'None found', `Nothing to ${choices.installationType.toLowerCase()}: choose a new installation.`);
        return result(this, 'SOFTWARE', 'PASS', 'None found');
      }
      const value = existing.dataOnly ? `Data folder only (${existing.dataDir})` : `NxGen ${existing.version ?? '?'} in ${existing.installDir ?? existing.dataDir}`;
      if (choices.installationType === 'NEW' && !existing.dataOnly) return result(this, 'SOFTWARE', 'FAIL', value, 'NxGen is already installed on this computer: choose Upgrade or Repair, or uninstall it first.');
      if (choices.installationType === 'NEW') return result(this, 'SOFTWARE', 'WARNING', value, 'An earlier installation left its data folder. The new installation will reuse it (records are never deleted).');
      return result(this, 'SOFTWARE', 'PASS', value, 'The database and data are copied to the backup folder before anything changes; records are kept.');
    },
  },
];

function fromLocation(p: Pick<Probe, 'id' | 'label'>, locations: LocationReport, key: 'application' | 'data' | 'backup'): CheckResult {
  const c = locations.checks.find((x) => x.key === key);
  if (!c) return result(p, 'SYSTEM', 'FAIL', '—', 'Location not checked.');
  const value = c.availableBytes === null ? c.path : `${fmtBytes(c.availableBytes)} available${c.fileSystem ? ` · ${c.fileSystem}` : ''}`;
  return result(p, 'SYSTEM', c.status, value, c.detail);
}

export const CHECK_COUNT = PROBES.length;

/** Runs every probe in order, reporting progress; a probe that throws becomes a FAIL with the error. */
export async function runScan(host: Host, choices: InstallerChoices, locations: LocationReport, onProgress?: (p: ScanProgress) => void): Promise<ScanResult> {
  const startedAt = new Date().toISOString();
  const results: CheckResult[] = [];
  for (const [i, probe] of PROBES.entries()) {
    onProgress?.({ done: i, total: PROBES.length, currentId: probe.id, currentLabel: probe.label, results: [...results] });
    try {
      results.push(await probe.run(host, choices, locations));
    } catch (err) {
      results.push(result(probe, 'ENVIRONMENT', 'FAIL', 'Check failed', (err as Error).message));
    }
  }
  onProgress?.({ done: PROBES.length, total: PROBES.length, currentId: '', currentLabel: 'Done', results: [...results] });
  return summarize(results, startedAt, new Date().toISOString());
}

export function summarize(results: CheckResult[], startedAt: string, finishedAt: string): ScanResult {
  const blocking = results.filter((r) => r.status === 'FAIL').length;
  const warnings = results.filter((r) => r.status === 'WARNING').length;
  return {
    startedAt,
    finishedAt,
    results,
    readiness: blocking ? 'BLOCKED' : warnings ? 'READY_WITH_WARNINGS' : 'READY',
    blocking,
    warnings,
    prerequisites: prerequisitesOf(results),
  };
}

/** The components screen 7 lists: everything the package installs besides NxGen itself. */
export function prerequisitesOf(results: CheckResult[]): Prerequisite[] {
  const out: Prerequisite[] = [];
  for (const r of results) {
    if (r.group !== 'SOFTWARE' || r.id === 'EXISTING') continue;
    if (r.action === 'WILL_INSTALL') out.push({ id: r.id, component: r.label, status: 'NOT_INSTALLED', action: 'INSTALL', detail: r.detail });
    else if (r.action === 'ALREADY_INSTALLED') out.push({ id: r.id, component: r.label, status: 'INSTALLED', action: 'ALREADY_INSTALLED', detail: r.detail });
    else if (r.id === 'CAMERA') out.push({ id: r.id, component: r.label, status: 'OPTIONAL', action: 'SKIP', detail: r.detail });
  }
  return out;
}
