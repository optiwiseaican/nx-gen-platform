import { CHECK_COUNT, runScan, summarize } from '../checks';
import type { Host, VolumeInfo } from '../host';
import { checkLocations, defaultLocations, GB, lockedLocations, LIMITS } from '../locations';
import { buildPlan } from '../plan';
import type { CheckResult, ExistingInstallation, InstallerChoices, LocationReport, ScanProgress } from '../types';

const PAYLOAD = 600 * 1024 ** 2;
const volume = (over: Partial<VolumeInfo> = {}): VolumeInfo => ({ root: 'C:\\', fileSystem: 'NTFS', driveType: 'FIXED', freeBytes: 400 * GB, totalBytes: 1000 * GB, writable: true, ...over });

/** A healthy Windows 11 lab PC; tests override what they need. */
function fakeHost(over: Partial<Host> = {}, volumes: Record<string, VolumeInfo | null> = {}): Host {
  return {
    platform: 'win32',
    os: async () => ({ name: 'Windows 11 Pro', version: '23H2', build: 22631, arch: 'x64', bits: 64 }),
    cpu: async () => ({ model: 'Intel Core i7-10700', logicalCores: 16, arch: 'x64' }),
    memory: async () => ({ totalBytes: 16 * GB }),
    elevated: async () => true,
    pendingRestart: async () => false,
    time: async () => ({ synchronized: true, source: 'time.windows.com', offsetSeconds: 0.2 }),
    power: async () => ({ sleepOnAcMinutes: 0 }),
    security: async () => ({ antivirus: [{ name: 'Microsoft Defender', enabled: true }], firewallEnabled: true, endpointProtection: [] }),
    port: async () => ({ free: true, owner: null }),
    serialAdapters: async () => [{ path: 'COM5', description: 'Espressif USB serial/JTAG' }],
    idsPeak: async () => ({ installed: false, version: null }),
    vcRuntime: async () => ({ installed: true, version: '14.40' }),
    idsPeakBundled: async () => true,
    existingNxGen: async () => null,
    volume: async (path) => {
      const drive = path.slice(0, 3).toUpperCase();
      return drive in volumes ? volumes[drive] : volume({ root: drive });
    },
    ...over,
  };
}

const choices = (over: Partial<InstallerChoices> = {}): InstallerChoices => ({
  installationType: 'NEW',
  deploymentType: 'STANDALONE',
  locations: { application: 'C:\\Program Files\\NxGen', data: 'D:\\NxGenData', backup: 'E:\\NxGenBackup' },
  installCamera: true,
  ...over,
});

const okLocations = async (host: Host, c = choices()) => checkLocations(host, c.locations, PAYLOAD, c.installationType, await host.existingNxGen());
const byId = (r: { results: CheckResult[] }, id: string) => r.results.find((x) => x.id === id)!;

describe('installation locations', () => {
  it('has sensible defaults per platform', () => {
    expect(defaultLocations('win32', { ProgramFiles: 'C:\\Program Files', ProgramData: 'C:\\ProgramData' })).toEqual({
      application: 'C:\\Program Files\\NxGen',
      data: 'C:\\ProgramData\\NxGen',
      backup: 'C:\\ProgramData\\NxGen\\backups',
    });
    expect(defaultLocations('linux').data).toBe('/var/lib/nxgen');
  });

  it('passes three local NTFS disks with room, and warns when backups share the data disk', async () => {
    const r = await okLocations(fakeHost());
    expect(r.ok).toBe(true);
    expect(r.checks.map((c) => c.status)).toEqual(['PASS', 'PASS', 'PASS']);
    const same = await checkLocations(fakeHost(), { application: 'C:\\Program Files\\NxGen', data: 'C:\\ProgramData\\NxGen', backup: 'C:\\ProgramData\\NxGen\\backups' }, PAYLOAD, 'NEW', null);
    expect(same.ok).toBe(true);
    expect(same.checks[2]).toMatchObject({ status: 'WARNING', detail: expect.stringContaining('Same disk as the data folder') });
  });

  it('refuses network, removable, FAT and cloud-synced folders, and data inside the program', async () => {
    const host = fakeHost({}, { 'N:\\': volume({ root: 'N:\\', driveType: 'NETWORK' }), 'F:\\': volume({ root: 'F:\\', fileSystem: 'exFAT' }), 'U:\\': volume({ root: 'U:\\', driveType: 'REMOVABLE' }), 'X:\\': null });
    const r = await checkLocations(host, { application: 'N:\\NxGen', data: 'F:\\Data', backup: 'U:\\Backups' }, PAYLOAD, 'NEW', null);
    expect(r.checks.map((c) => c.status)).toEqual(['FAIL', 'FAIL', 'PASS']);
    expect(r.checks[0].detail).toMatch(/network drive/);
    expect(r.checks[1].detail).toMatch(/exFAT/);
    const cloud = await checkLocations(host, { application: 'C:\\Program Files\\NxGen', data: 'C:\\Users\\lab\\OneDrive - Crest\\NxGen', backup: 'X:\\b' }, PAYLOAD, 'NEW', null);
    expect(cloud.checks[1].detail).toMatch(/cloud service/);
    expect(cloud.checks[2].detail).toMatch(/drive does not exist/);
    const inside = await checkLocations(host, { application: 'C:\\Program Files\\NxGen', data: 'C:\\Program Files\\NxGen\\data', backup: '\\\\server\\share' }, PAYLOAD, 'NEW', null);
    expect(inside.checks[1].detail).toMatch(/inside the application folder/);
    expect(inside.checks[2].detail).toMatch(/network share/);
    expect(inside.ok).toBe(false);
  });

  it('applies the space limits', async () => {
    const host = fakeHost({}, { 'C:\\': volume({ freeBytes: PAYLOAD + 100 * 1024 ** 2 }), 'D:\\': volume({ root: 'D:\\', freeBytes: 50 * GB }), 'G:\\': volume({ root: 'G:\\', freeBytes: 10 * GB }) });
    const r = await checkLocations(host, { application: 'C:\\Program Files\\NxGen', data: 'D:\\Data', backup: 'G:\\b' }, PAYLOAD, 'NEW', null);
    expect(r.checks[0]).toMatchObject({ status: 'FAIL', requiredBytes: PAYLOAD * LIMITS.applicationFreeFactor });
    expect(r.checks[1]).toMatchObject({ status: 'WARNING', recommendedBytes: LIMITS.dataRecommendedBytes });
    expect(r.checks[2]).toMatchObject({ status: 'WARNING' });
  });

  it('locks the data folder for upgrades and repairs', async () => {
    const existing: ExistingInstallation = { version: '2.0.0', installDir: 'C:\\Program Files\\NxGen', dataDir: 'C:\\ProgramData\\NxGen', installedBy: 'STANDARD_SETUP', platformInstanceId: 'NXG-PLT-1', dataOnly: false };
    expect(lockedLocations(defaultLocations('win32'), 'UPGRADE', existing)).toEqual({ application: 'C:\\Program Files\\NxGen', data: 'C:\\ProgramData\\NxGen', backup: 'C:\\ProgramData\\NxGen\\backups' });
    const moved = await checkLocations(fakeHost(), { application: 'C:\\Program Files\\NxGen', data: 'D:\\Elsewhere', backup: 'E:\\b' }, PAYLOAD, 'UPGRADE', existing);
    expect(moved.checks[1]).toMatchObject({ status: 'FAIL', detail: expect.stringContaining('keeps the existing data folder') });
  });
});

describe('system scan', () => {
  it('reports every check as PASS on a healthy lab PC, with the prerequisites it will install', async () => {
    const host = fakeHost();
    const progress: ScanProgress[] = [];
    const scan = await runScan(host, choices(), await okLocations(host), (p) => progress.push(p));
    expect(scan.results).toHaveLength(CHECK_COUNT);
    expect(scan.results.filter((r) => r.status === 'FAIL' || r.status === 'WARNING')).toEqual([]);
    expect(scan.readiness).toBe('READY');
    expect(progress[0]).toMatchObject({ done: 0, currentId: 'OS' });
    expect(progress[progress.length - 1]).toMatchObject({ done: CHECK_COUNT, total: CHECK_COUNT });
    expect(scan.prerequisites.map((p) => [p.component, p.action])).toEqual([
      ['Microsoft Visual C++ Runtime', 'ALREADY_INSTALLED'],
      ['NxGen Database Engine', 'INSTALL'],
      ['IDS Camera Software', 'INSTALL'],
    ]);
  });

  it('blocks on 32-bit Windows, no administrator rights, busy ports and an existing NxGen for a new install', async () => {
    const existing: ExistingInstallation = { version: '2.0.0', installDir: 'C:\\Program Files\\NxGen', dataDir: 'C:\\ProgramData\\NxGen', installedBy: 'STANDARD_SETUP', platformInstanceId: null, dataOnly: false };
    const host = fakeHost({
      os: async () => ({ name: 'Windows 10 Pro', version: '21H2', build: 19044, arch: 'x86', bits: 32 }),
      elevated: async () => false,
      port: async (port) => (port === 47811 ? { free: false, owner: 'postgres.exe' } : { free: true, owner: null }),
      existingNxGen: async () => existing,
    });
    const scan = await runScan(host, choices(), await okLocations(host));
    expect(byId(scan, 'OS')).toMatchObject({ status: 'FAIL' });
    expect(byId(scan, 'ADMIN')).toMatchObject({ status: 'FAIL' });
    expect(byId(scan, 'PORTS')).toMatchObject({ status: 'FAIL', value: expect.stringContaining('postgres.exe') });
    expect(byId(scan, 'EXISTING')).toMatchObject({ status: 'FAIL', detail: expect.stringContaining('Upgrade or Repair') });
    expect(scan.readiness).toBe('BLOCKED');
    expect(scan.blocking).toBe(4);
  });

  it('warns about old Windows, little memory, few cores, sleep, clock drift, antivirus off and a missing camera driver', async () => {
    const host = fakeHost({
      os: async () => ({ name: 'Windows 10 Pro', version: '21H2', build: 19044, arch: 'x64', bits: 64 }),
      cpu: async () => ({ model: 'Celeron', logicalCores: 2, arch: 'x64' }),
      memory: async () => ({ totalBytes: 6 * GB }),
      power: async () => ({ sleepOnAcMinutes: 30 }),
      time: async () => ({ synchronized: true, source: 'ntp', offsetSeconds: 125 }),
      security: async () => ({ antivirus: [{ name: 'Defender', enabled: false }], firewallEnabled: false, endpointProtection: [] }),
      pendingRestart: async () => true,
      idsPeakBundled: async () => false,
    });
    const scan = await runScan(host, choices(), await okLocations(host));
    expect(scan.results.filter((r) => r.status === 'WARNING').map((r) => r.id)).toEqual(['OS', 'CPU', 'MEMORY', 'FIREWALL', 'ENDPOINT', 'RESTART', 'TIME', 'POWER', 'CAMERA']);
    expect(scan.readiness).toBe('READY_WITH_WARNINGS');
    expect(scan.warnings).toBe(9);
    expect(byId(scan, 'TIME').value).toBe('Off by 125 s (ntp)');
  });

  it('treats an upgrade of a standard-setup install as keeping its database', async () => {
    const existing: ExistingInstallation = { version: '2.0.0', installDir: 'C:\\Program Files\\NxGen', dataDir: 'C:\\ProgramData\\NxGen', installedBy: 'STANDARD_SETUP', platformInstanceId: 'NXG-PLT-1', dataOnly: false };
    const host = fakeHost({ existingNxGen: async () => existing, idsPeak: async () => ({ installed: true, version: '2.15' }) });
    const c = choices({ installationType: 'UPGRADE', locations: { application: 'C:\\Program Files\\NxGen', data: 'C:\\ProgramData\\NxGen', backup: 'E:\\NxGenBackup' } });
    const scan = await runScan(host, c, await okLocations(host, c));
    expect(byId(scan, 'EXISTING')).toMatchObject({ status: 'PASS', detail: expect.stringContaining('backup folder') });
    expect(byId(scan, 'DATABASE_ENGINE').action).toBe('ALREADY_INSTALLED');
    expect(scan.prerequisites.every((p) => p.action === 'ALREADY_INSTALLED')).toBe(true);
    const plan = buildPlan(c, scan, 11);
    expect(plan.steps.map((s) => s.label)).toEqual([
      'Back up the database and data',
      'Remove the earlier NxGen program',
      'Replace the NxGen program files',
      'Register the NxGen Windows service',
      'Close the record folders to Windows users',
      'Record the installation locations',
      'Update the database schema',
      'Verify the licensing trust keys',
      'Verify the instrument gateway and camera helper',
      'Refresh shortcuts and the uninstall entry',
      'Start NxGen and verify the installation',
      'Generate the installation evidence',
    ]);

    // An installed NxGen runs as a Windows service: its own ports are busy, and the upgrade stops it first.
    const own = (owner: string) => fakeHost({ existingNxGen: async () => existing, port: async (port) => ({ free: false, owner: port === 47811 ? 'postgres.exe' : owner }) });
    expect(byId(await runScan(own('NxGen.exe'), c, await okLocations(host, c)), 'PORTS')).toMatchObject({ status: 'PASS', value: 'In use by the installed NxGen' });
    // Another program on NxGen's port still blocks.
    expect(byId(await runScan(own('python.exe'), c, await okLocations(host, c)), 'PORTS')).toMatchObject({ status: 'FAIL' });
  });

  it('turns a probe that throws into a failed check instead of stopping the scan', async () => {
    const host = fakeHost({ security: async () => { throw new Error('WMI unavailable'); } });
    const scan = await runScan(host, choices(), await okLocations(host));
    expect(byId(scan, 'FIREWALL')).toMatchObject({ status: 'FAIL', detail: 'WMI unavailable' });
    expect(scan.results).toHaveLength(CHECK_COUNT);
  });

  it('marks a development preview on macOS as warnings, never as ready for a validated install', async () => {
    const host = fakeHost({ platform: 'darwin', os: async () => ({ name: 'macOS', version: '15.1', build: null, arch: 'arm64', bits: 64 }), cpu: async () => ({ model: 'Apple M2', logicalCores: 8, arch: 'arm64' }), vcRuntime: async () => ({ installed: null, version: null }) });
    const loc: LocationReport = { checks: [], ok: true };
    const scan = await runScan(host, choices(), loc);
    expect(byId(scan, 'OS').status).toBe('WARNING');
    expect(byId(scan, 'CPU').status).toBe('PASS');
    expect(byId(scan, 'VC_RUNTIME')).toMatchObject({ status: 'INFO' });
    expect(summarize(scan.results, scan.startedAt, scan.finishedAt).readiness).not.toBe('READY');
  });
});

describe('installation plan', () => {
  it('lists the real steps for a new installation with every prerequisite', async () => {
    const host = fakeHost({ vcRuntime: async () => ({ installed: false, version: null }) });
    const c = choices();
    const scan = await runScan(host, c, await okLocations(host));
    // The package does not carry the Visual C++ runtime: a warning, never a promise to install it.
    expect(scan.results.find((r) => r.id === 'VC_RUNTIME')).toMatchObject({ status: 'WARNING' });
    const plan = buildPlan(c, scan, 11);
    expect(plan.steps.map((s) => s.label)).toEqual([
      'Install the IDS camera software (IDS peak)',
      'Copy the NxGen application',
      'Register the NxGen Windows service',
      'Create the controlled-data and backup folders',
      'Close the record folders to Windows users',
      'Record the installation locations',
      'Create the NxGen database engine',
      'Create the NxGen database and apply the schema',
      'Create the Platform Instance identity',
      'Install the licensing trust keys',
      'Install the instrument gateway and camera helper',
      'Create shortcuts and the uninstall entry',
      'Start NxGen and verify the installation',
      'Generate the installation evidence',
    ]);
    expect(plan.steps[7].detail).toBe('11 migrations');
    expect(plan.steps.map((s) => s.number)).toEqual(plan.steps.map((_, i) => i + 1));
    expect(plan.willNot).toContain('Delete existing customer files, records or backups');
  });
});
