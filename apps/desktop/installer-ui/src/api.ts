/**
 * The bridge to the installer's main process (window.installer, see installer-preload.ts). In a
 * plain browser, with no bridge, a mock stands in so the screens can be developed and screenshot
 * without Electron: ?mock=blocked|warnings|existing changes what the fake computer looks like.
 */
import type { CheckResult, ExistingInstallation, InstallationPlan, InstallerApi, InstallerChoices, InstallerContext, LocationReport, Locations, PackageVerification, ScanProgress, ScanResult } from '../../src/installer/types';

export type { CheckResult, ExistingInstallation, InstallationPlan, InstallerChoices, InstallerContext, LocationReport, Locations, PackageVerification, ScanProgress, ScanResult };
export type Api = InstallerApi & { lockedLocations(type: InstallerChoices['installationType']): Promise<Locations>; platform: NodeJS.Platform };

declare global {
  interface Window {
    installer?: Api;
  }
}

export const api: Api = window.installer ?? mockApi();

function mockApi(): Api {
  const q = new URLSearchParams(location.search);
  const mode = q.get('mock') ?? 'ready';
  const listeners = new Set<(p: ScanProgress) => void>();
  const GB = 1024 ** 3;
  const existing: ExistingInstallation | null =
    mode === 'existing' ? { version: '2.0.0', installDir: 'C:\\Program Files\\NxGen', dataDir: 'C:\\ProgramData\\NxGen', installedBy: 'STANDARD_SETUP', platformInstanceId: 'NXG-PLT-1C0A-D394', dataOnly: false } : null;
  const ctx: InstallerContext = {
    productName: 'NxGen Compliance Platform',
    version: '2.0.0',
    buildNumber: '20261127.1',
    publisher: 'AICAN',
    installationId: 'NXI-2026-A3F9C2',
    platform: 'win32',
    packageDir: 'C:\\Users\\lab\\AppData\\Local\\Temp\\nxgen-setup',
    payloadBytes: 612 * 1024 ** 2,
    defaults: { application: 'C:\\Program Files\\NxGen', data: 'D:\\NxGenData', backup: 'E:\\NxGenBackup' },
    existing,
    availableSteps: 8,
  };
  const r = (id: string, group: CheckResult['group'], label: string, status: CheckResult['status'], value: string, detail?: string, action?: CheckResult['action']): CheckResult => ({ id, group, label, status, value, ...(detail ? { detail } : {}), ...(action ? { action } : {}) });
  const results: CheckResult[] = [
    r('OS', 'SYSTEM', 'Operating System', mode === 'blocked' ? 'FAIL' : 'PASS', mode === 'blocked' ? 'Windows 10 Home 21H1 32-bit' : 'Windows 11 Pro 23H2 64-bit', mode === 'blocked' ? 'NxGen needs 64-bit Windows.' : undefined),
    r('CPU', 'SYSTEM', 'Processor', 'PASS', 'Intel(R) Core(TM) i7-10700 CPU @ 2.90GHz (16 logical cores)'),
    r('MEMORY', 'SYSTEM', 'Memory', mode === 'warnings' ? 'WARNING' : 'PASS', mode === 'warnings' ? '6 GB' : '16 GB', mode === 'warnings' ? '8 GB or more is recommended.' : undefined),
    r('STORAGE_APP', 'SYSTEM', 'Application Storage', 'PASS', '142 GB available · NTFS'),
    r('STORAGE_DATA', 'SYSTEM', 'Data Storage', 'PASS', '486 GB available · NTFS'),
    r('STORAGE_BACKUP', 'SYSTEM', 'Backup Storage', 'PASS', '920 GB available · NTFS', '920 GB available on a separate disk.'),
    r('ADMIN', 'SECURITY', 'Administrator Rights', mode === 'blocked' ? 'FAIL' : 'PASS', mode === 'blocked' ? 'Not elevated' : 'Elevated', mode === 'blocked' ? 'Right-click the installer and choose "Run as administrator".' : undefined),
    r('FIREWALL', 'SECURITY', 'Windows Firewall', 'PASS', 'On', 'NxGen listens on this computer only and needs no firewall rule.'),
    r('ENDPOINT', 'SECURITY', 'Endpoint Protection', 'PASS', 'Microsoft Defender', 'Recorded in the Security Baseline report; if NxGen files are quarantined, add the NxGen folders to its exclusions.'),
    r('PORTS', 'ENVIRONMENT', 'Network Ports', 'PASS', '47810, 47811 free', 'Local ports only; nothing is opened to the network.'),
    r('RESTART', 'ENVIRONMENT', 'Pending Restart', 'PASS', 'None'),
    r('TIME', 'ENVIRONMENT', 'System Time', mode === 'warnings' ? 'WARNING' : 'PASS', mode === 'warnings' ? 'Not synchronised (Local CMOS Clock)' : 'Synchronised (time.windows.com)', mode === 'warnings' ? 'Audit trail timestamps come from this clock. Turn on time synchronisation (Windows Time / domain) before validation.' : undefined),
    r('POWER', 'ENVIRONMENT', 'Power Configuration', mode === 'warnings' ? 'WARNING' : 'PASS', mode === 'warnings' ? 'Sleeps after 30 min on mains power' : 'Never sleeps on mains power', mode === 'warnings' ? 'While the computer sleeps, meters and the USB dongle are not read. Set sleep to Never for a workstation that logs readings.' : undefined),
    r('SERIAL', 'ENVIRONMENT', 'Instrument Adapters', 'PASS', 'Espressif USB serial/JTAG on COM5'),
    r('VC_RUNTIME', 'SOFTWARE', 'Microsoft Visual C++ Runtime', 'PASS', 'Installed (14.40.33810)', undefined, 'ALREADY_INSTALLED'),
    r('DATABASE_ENGINE', 'SOFTWARE', 'NxGen Database Engine', 'PASS', 'Not installed', 'PostgreSQL 16, included in the package, listening on 127.0.0.1 only.', 'WILL_INSTALL'),
    r('CAMERA', 'SOFTWARE', 'IDS Camera Software', 'PASS', 'Not installed', 'IDS peak is included in the package and installed automatically.', 'WILL_INSTALL'),
    r('EXISTING', 'SOFTWARE', 'Previous NxGen Installation', existing ? 'PASS' : 'PASS', existing ? `NxGen 2.0.0 in ${existing.installDir}` : 'None found', existing ? 'Installed by the standard setup; its database is backed up before anything changes.' : undefined),
  ];
  const scanResult = (): ScanResult => {
    const blocking = results.filter((x) => x.status === 'FAIL').length;
    const warnings = results.filter((x) => x.status === 'WARNING').length;
    return {
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      results,
      readiness: blocking ? 'BLOCKED' : warnings ? 'READY_WITH_WARNINGS' : 'READY',
      blocking,
      warnings,
      prerequisites: [
        { id: 'VC_RUNTIME', component: 'Microsoft Visual C++ Runtime', status: 'INSTALLED', action: 'ALREADY_INSTALLED' },
        { id: 'DATABASE_ENGINE', component: 'NxGen Database Engine', status: 'NOT_INSTALLED', action: 'INSTALL', detail: 'PostgreSQL 16, included in the package, listening on 127.0.0.1 only.' },
        { id: 'CAMERA', component: 'IDS Camera Software', status: 'NOT_INSTALLED', action: 'INSTALL', detail: 'IDS peak is included in the package and installed automatically.' },
      ],
    };
  };
  const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
  return {
    platform: 'win32',
    getContext: async () => ctx,
    verifyPackage: async () => ({
      publisher: { label: 'Publisher', value: 'AICAN', status: 'PASS', detail: 'Signed with AICAN License Authority (nxk-09588d82d4301adf).' },
      version: { label: 'Installer version', value: '2.0.0 (build 20261127.1)', status: 'PASS' },
      signature: { label: 'Digital signature', value: 'Not signed', status: 'WARNING', detail: 'The setup program carries no code signature (no code-signing certificate yet). The package contents are still checked against the signed manifest below.' },
      integrity: { label: 'Package integrity', value: 'SHA-256 verified', status: 'PASS', detail: '1,412 files match the signed manifest.' },
      manifest: { label: 'Manifest', value: 'All required components present', status: 'PASS', detail: '1,412 files, 11 database migrations, built 2026-11-27T04:10:00Z.' },
      ok: true,
      development: false,
    }),
    checkLocations: async (locations: Locations): Promise<LocationReport> => ({
      ok: true,
      checks: [
        { key: 'application', path: locations.application, status: 'PASS', detail: '142 GB available.', requiredBytes: 1.2 * GB, recommendedBytes: null, availableBytes: 142 * GB, fileSystem: 'NTFS', driveType: 'FIXED' },
        { key: 'data', path: locations.data, status: 'PASS', detail: '486 GB available.', requiredBytes: 20 * GB, recommendedBytes: 100 * GB, availableBytes: 486 * GB, fileSystem: 'NTFS', driveType: 'FIXED' },
        { key: 'backup', path: locations.backup, status: locations.backup.startsWith(locations.data) ? 'WARNING' : 'PASS', detail: locations.backup.startsWith(locations.data) ? 'Same disk as the data folder (D:\\): a disk failure would lose the data and its backups together.' : '920 GB available on a separate disk.', requiredBytes: 0, recommendedBytes: 50 * GB, availableBytes: 920 * GB, fileSystem: 'NTFS', driveType: 'FIXED' },
      ],
    }),
    lockedLocations: async (type) => (type === 'NEW' || !existing ? ctx.defaults : { application: existing.installDir!, data: existing.dataDir!, backup: `${existing.dataDir}\\backups` }),
    browseFolder: async (current) => current,
    scan: async () => {
      const done: CheckResult[] = [];
      for (const [i, x] of results.entries()) {
        for (const l of listeners) l({ done: i, total: results.length, currentId: x.id, currentLabel: x.label, results: [...done] });
        await sleep(q.has('fast') ? 10 : 220);
        done.push(x);
      }
      for (const l of listeners) l({ done: results.length, total: results.length, currentId: '', currentLabel: 'Done', results: [...done] });
      return scanResult();
    },
    onScanProgress: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    exportReadiness: async () => 'C:\\Users\\lab\\Documents\\NxGen-System-Readiness-NXI-2026-A3F9C2.json',
    plan: async (choices: InstallerChoices): Promise<InstallationPlan> => ({
      steps: [
        'Install the IDS camera software (IDS peak)',
        'Copy the NxGen application',
        'Create the controlled-data and backup folders',
        'Apply folder permissions',
        'Record the installation locations',
        'Create the NxGen database engine',
        'Create the NxGen database and apply the schema',
        'Create the Platform Instance identity',
        'Install the licensing trust keys',
        'Install the instrument gateway and camera helper',
        'Create shortcuts and the uninstall entry',
        'Start NxGen and verify the installation',
        'Generate the installation evidence',
      ].map((label, i) => ({ number: i + 1, label, detail: i === 1 ? choices.locations.application : i === 6 ? '11 migrations' : undefined })),
      willNot: ['Disable antivirus or endpoint protection', 'Disable the Windows Firewall or add firewall rules', 'Delete unrelated software', 'Delete existing customer files, records or backups', 'Send anything to the internet'],
    }),
    quit: async () => {
      console.log('quit');
    },
  };
}
