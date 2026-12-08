import { createHash } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { summarize } from '../checks';
import { InstallOps, runInstall } from '../engine';
import { evidenceDir, exportEvidence, verifyEvidence, installationReportHtml, writeEvidence } from '../evidence';
import { Installation } from '../install-ops';
import type { CheckResult, InstallationVerificationReport, InstallerChoices, InstallProgress, ScanResult } from '../types';
import { refusal, uninstallScript } from '../uninstall';

jest.mock('electron', () => ({ app: {}, dialog: {} }), { virtual: true });

const choices: InstallerChoices = { installationType: 'NEW', deploymentType: 'STANDALONE', locations: { application: 'C:\\Program Files\\NxGen', data: 'D:\\NxGenData', backup: 'E:\\Backup' }, installCamera: true };
const check = (id: string, action?: CheckResult['action']): CheckResult => ({ id, group: 'SOFTWARE', label: id, status: 'PASS', value: '', ...(action ? { action } : {}) });
const scan = (camera = true): ScanResult => summarize([check('DATABASE_ENGINE', 'WILL_INSTALL'), ...(camera ? [check('CAMERA', 'WILL_INSTALL')] : [])], '2026-12-03T00:00:00Z', '2026-12-03T00:00:01Z');

function fakeOps(fail: Partial<Record<keyof InstallOps, string>> = {}) {
  const calls: string[] = [];
  const op = (name: keyof InstallOps) => async () => {
    calls.push(name);
    if (fail[name]) throw new Error(fail[name]);
    return name as string;
  };
  const ops = { logFile: null, log: () => undefined } as unknown as InstallOps;
  for (const name of ['backupData', 'removeOldProgram', 'installCamera', 'copyProgram', 'removeProgram', 'registerService', 'unregisterService', 'createFolders', 'writeInstallRecord', 'removeInstallRecord', 'createDatabase', 'startDatabase', 'initializePlatform', 'startService', 'createShortcuts', 'removeShortcuts', 'registerUninstall', 'unregisterUninstall', 'stopAll'] as (keyof InstallOps)[])
    (ops as unknown as Record<string, unknown>)[name] = op(name);
  return { ops, calls };
}

describe('install engine', () => {
  it('runs the steps in order and reports each state', async () => {
    const { ops, calls } = fakeOps();
    const seen: InstallProgress[] = [];
    const r = await runInstall(ops, choices, scan(), (p) => seen.push(p));
    expect(calls).toEqual(['installCamera', 'copyProgram', 'registerService', 'createFolders', 'writeInstallRecord', 'createDatabase', 'startDatabase', 'initializePlatform', 'startService', 'createShortcuts', 'registerUninstall']);
    expect(r).toMatchObject({ state: 'DONE', warnings: 0, errors: 0 });
    expect(r.steps.every((s) => s.state === 'DONE')).toBe(true);
    expect(seen[0].steps[0].state).toBe('RUNNING');
  });

  it('an upgrade backs the records up first, then removes the earlier program, then installs', async () => {
    const { ops, calls } = fakeOps();
    const r = await runInstall(ops, { ...choices, installationType: 'UPGRADE' }, scan(false), () => undefined);
    expect(calls.slice(0, 3)).toEqual(['backupData', 'removeOldProgram', 'copyProgram']);
    expect(r.state).toBe('DONE');
  });

  it('an upgrade whose backup fails changes nothing', async () => {
    const { ops, calls } = fakeOps({ backupData: 'database still running' });
    const r = await runInstall(ops, { ...choices, installationType: 'UPGRADE' }, scan(false), () => undefined);
    expect(r.state).toBe('FAILED');
    expect(calls).toEqual(['backupData', 'stopAll']);
  });

  it('skips the camera step when the scan does not install it', async () => {
    const { ops, calls } = fakeOps();
    await runInstall(ops, choices, scan(false), () => undefined);
    expect(calls[0]).toBe('copyProgram');
  });

  it('goes on with a warning when the camera software fails', async () => {
    const { ops } = fakeOps({ installCamera: 'code 1603' });
    const r = await runInstall(ops, choices, scan(), () => undefined);
    expect(r).toMatchObject({ state: 'DONE', warnings: 1 });
    expect(r.steps[0]).toMatchObject({ state: 'WARNING', detail: 'code 1603' });
  });

  it('on a failure stops NxGen and undoes its own work newest first, never the data folder', async () => {
    const { ops, calls } = fakeOps({ startService: 'did not answer' });
    const r = await runInstall(ops, choices, scan(false), () => undefined);
    expect(r).toMatchObject({ state: 'FAILED', errors: 1, rolledBack: true, error: 'NxGen service and database schema: did not answer' });
    expect(r.steps.map((s) => s.state)).toEqual(['DONE', 'DONE', 'DONE', 'DONE', 'DONE', 'DONE', 'DONE', 'FAILED', 'SKIPPED', 'SKIPPED']);
    // Folders and the database have no undo at all.
    expect(calls.slice(calls.indexOf('startService') + 1)).toEqual(['stopAll', 'removeInstallRecord', 'unregisterService', 'removeProgram']);
  });
});

describe('installation on disk', () => {
  const root = mkdtempSync(join(tmpdir(), 'nxgen-install-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const pkg = join(root, 'package');
  const locations = { application: join(root, 'Program Files', 'NxGen'), data: join(root, 'data'), backup: join(root, 'backup') };
  const make = () => new Installation({ packageDir: pkg, locations, programDataDir: join(root, 'ProgramData'), installationId: 'NXI-2026-TEST01', buildNumber: '1', localBuild: true, trustedKeys: [], platform: 'linux' });

  beforeAll(() => {
    mkdirSync(join(pkg, 'resources', 'server', 'dist'), { recursive: true });
    mkdirSync(join(pkg, 'resources', 'ids-peak'), { recursive: true });
    writeFileSync(join(pkg, 'NxGen.exe'), 'exe');
    writeFileSync(join(pkg, 'resources', 'server', 'dist', 'main.js'), '1');
    writeFileSync(join(pkg, 'resources', 'ids-peak', 'ids-setup.exe'), 'big');
  });

  it('copies the program without the IDS setup, and removes only what it created', async () => {
    const i = make();
    expect(await i.copyProgram()).toMatch(/^2 files/);
    expect(existsSync(join(locations.application, 'resources', 'server', 'dist', 'main.js'))).toBe(true);
    expect(existsSync(join(locations.application, 'resources', 'ids-peak'))).toBe(false);
    await i.removeProgram();
    expect(existsSync(locations.application)).toBe(false);

    // A folder that already held files is not removed by a rollback.
    mkdirSync(locations.application, { recursive: true });
    writeFileSync(join(locations.application, 'keep.txt'), 'x');
    const again = make();
    await again.copyProgram();
    await again.removeProgram();
    expect(existsSync(join(locations.application, 'keep.txt'))).toBe(true);
  });

  it('installs only the files the release manifest lists', async () => {
    const sha = (text: string) => createHash('sha256').update(text).digest('hex');
    const files = [{ path: 'NxGen.exe', size: 3, sha256: sha('exe') }, { path: 'resources/server/dist/main.js', size: 1, sha256: sha('1') }];
    writeFileSync(join(pkg, 'manifest.json'), JSON.stringify({ format: 'NXMANIFEST-1', product: 'NxGen', publisher: 'x', version: '2.0.0', buildNumber: '1', files, migrations: [] }));
    // Left in the package by a build tool after the manifest was written: no checksum, so not installed.
    writeFileSync(join(pkg, 'resources', 'elevate.exe'), 'unlisted');
    const to = join(root, 'Manifest Only');
    const i = new Installation({ ...make().o, locations: { ...locations, application: to } });
    expect(await i.copyProgram()).toMatch(/1 unlisted file\(s\) left out/);
    expect(existsSync(join(to, 'NxGen.exe'))).toBe(true);
    expect(existsSync(join(to, 'manifest.json'))).toBe(true);
    expect(existsSync(join(to, 'resources', 'elevate.exe'))).toBe(false);
    rmSync(join(pkg, 'manifest.json'));
    rmSync(join(pkg, 'resources', 'elevate.exe'));
  });

  it('records the locations where the app looks for them, and puts back an earlier record on rollback', async () => {
    const i = make();
    await i.createFolders();
    const fixed = join(root, 'ProgramData', 'install.json');
    writeFileSync(fixed, 'earlier');
    await i.writeInstallRecord();
    expect(JSON.parse(readFileSync(fixed, 'utf8'))).toMatchObject({ format: 'NXINSTALL-1', installationId: 'NXI-2026-TEST01', data: locations.data, backup: locations.backup });
    expect(existsSync(join(locations.data, 'install.json'))).toBe(true);
    await i.removeInstallRecord();
    expect(readFileSync(fixed, 'utf8')).toBe('earlier');
    expect(existsSync(locations.data)).toBe(true);
  });

  it('upgrade: copies database and data to the backup folder and removes only the program folder', async () => {
    mkdirSync(join(locations.data, 'database'), { recursive: true });
    mkdirSync(join(locations.data, 'data', 'platform'), { recursive: true });
    writeFileSync(join(locations.data, 'database', 'PG_VERSION'), '16');
    writeFileSync(join(locations.data, 'data', 'platform', 'identity.json'), '{}');
    const old = join(root, 'OldNxGen');
    mkdirSync(join(old, 'resources'), { recursive: true });
    writeFileSync(join(old, 'NxGen'), 'old');
    const existing = { version: '2.0.0', installDir: old, dataDir: locations.data, installedBy: 'SMART_INSTALLER' as const, platformInstanceId: null, dataOnly: false };
    const i = new Installation({ packageDir: pkg, locations, existing, programDataDir: join(root, 'ProgramData'), installationId: 'NXI-2026-UPG001', buildNumber: '1', localBuild: true, trustedKeys: [], platform: 'linux' });
    expect(await i.backupData()).toMatch(/^2 files/);
    expect(existsSync(join(locations.backup, 'pre-upgrade-NXI-2026-UPG001', 'database', 'PG_VERSION'))).toBe(true);
    expect(await i.removeOldProgram()).toMatch(/records untouched/);
    expect(existsSync(old)).toBe(false);

    // Left half-removed by an interrupted attempt (NxGen.exe already gone): still recognised and removed.
    mkdirSync(join(old, 'resources'), { recursive: true });
    writeFileSync(join(old, 'resources', 'app.asar'), 'archive');
    expect(await i.removeOldProgram()).toMatch(/records untouched/);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(join(locations.data, 'database', 'PG_VERSION'))).toBe(true);

    // A folder that is not an NxGen program, or that holds the data folder, is refused.
    const other = join(root, 'Other');
    mkdirSync(other);
    writeFileSync(join(other, 'file.txt'), 'x');
    const refuse = (installDir: string) => new Installation({ ...i.o, existing: { ...existing, installDir } }).removeOldProgram();
    await expect(refuse(other)).rejects.toThrow(/does not look like/);
    await expect(refuse(root)).rejects.toThrow(/inside the program folder/);
    expect(existsSync(join(other, 'file.txt'))).toBe(true);
  });

  it('accepts only an NXG activation key', () => {
    const i = make();
    expect(i.saveActivationKey('')).toBeNull();
    expect(i.saveActivationKey('hello')).toMatch(/NXG/);
    expect(i.saveActivationKey(' nxg-7k3m-qw9p-x2ta ')).toBeNull();
    expect(readFileSync(join(locations.data, 'activation-key.txt'), 'utf8')).toBe('NXG-7K3M-QW9P-X2TA');
  });

  it('writes the evidence documents with a manifest that verifies, and notices a changed document', () => {
    const verification: InstallationVerificationReport = { verifiedAt: '2026-12-03T00:01:00Z', result: 'PASS', platformInstanceId: 'NXG-PLT-1', groups: [{ id: 'FILES', title: 'Platform files', items: [{ label: 'x', status: 'PASS' }] }] };
    const progress: InstallProgress = { state: 'DONE', steps: [], startedAt: '2026-12-03T00:00:00Z', finishedAt: '2026-12-03T00:00:30Z', warnings: 0, errors: 0, logFile: null };
    const e = writeEvidence({ dataDir: locations.data, installationId: 'NXI-2026-TEST01', product: 'NxGen', version: '2.0.0', buildNumber: '1', publisher: 'CRESCENT SCIENTIFIC PVT. LTD.', choices, scan: scan(), progress, verification, journal: [{ at: 'now', line: 'x' }], components: null });
    expect(e.integrity).toBe('VERIFIED');
    expect(e.files.map((f) => f.title)).toEqual(['System Readiness Report', 'Installation Report', 'Environment Baseline', 'Installed Component Manifest', 'File Verification Report', 'Service Verification Report', 'Database Verification Report', 'Security Baseline Report', 'Installation Journal', 'Evidence Manifest']);
    const copy = exportEvidence(evidenceDir(locations.data, 'NXI-2026-TEST01'), join(root, 'usb'), 'NXI-2026-TEST01');
    expect(verifyEvidence(copy)).toBe(true);
    writeFileSync(join(copy, 'installation-report.json'), '{}');
    expect(verifyEvidence(copy)).toBe(false);
  });

  it('writes the installation report as one readable page, with every check and no raw markup from the data', () => {
    const verification: InstallationVerificationReport = { verifiedAt: '2026-12-03T00:01:00Z', result: 'PASS_WITH_WARNING', platformInstanceId: 'NXG-PLT-1', groups: [{ id: 'FILES', title: 'Platform files', items: [{ label: 'Files <match>', status: 'PASS', method: 'SHA-256', expected: '3 files', actual: '3 files' }] }] };
    const progress: InstallProgress = { state: 'DONE', steps: [{ id: 'PROGRAM', label: 'NxGen application', state: 'DONE', detail: '3 files' }], startedAt: '2026-12-03T00:00:00Z', finishedAt: '2026-12-03T00:00:30Z', warnings: 0, errors: 0, logFile: null };
    const html = installationReportHtml({ installationId: 'NXI-2026-TEST01', product: 'NxGen', version: '2.0.0', buildNumber: '1', publisher: 'CRESCENT SCIENTIFIC PVT. LTD.', choices, progress, verification });
    for (const text of ['NXI-2026-TEST01', 'NXG-PLT-1', 'PASS WITH WARNING', 'NxGen application', 'Files &lt;match&gt;', 'SHA-256']) expect(html).toContain(text);
    expect(html).not.toContain('<match>');
  });
});

describe('uninstall', () => {
  const plan = { appDir: 'C:\\Program Files\\NxGen', dataDir: 'C:\\ProgramData\\NxGen', pid: 4242, shortcuts: ['C:\\Users\\Public\\Desktop\\NxGen.lnk'] };
  const present = () => true;

  it('removes the program folder, shortcuts and Windows entry, and never names the data folder for deletion', () => {
    const script = uninstallScript(plan);
    expect(script).toContain('rmdir /s /q "C:\\Program Files\\NxGen"');
    expect(script).toContain('del /f /q "C:\\Users\\Public\\Desktop\\NxGen.lnk"');
    expect(script).toContain('reg delete "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\NxGen"');
    // The Windows service is stopped (and waited for) and removed before the program folder goes.
    const lines = script.split('\r\n');
    expect(lines.indexOf('sc stop NxGen >nul 2>&1')).toBeGreaterThan(-1);
    expect(lines.indexOf('sc delete NxGen >nul 2>&1')).toBeGreaterThan(lines.indexOf('sc stop NxGen >nul 2>&1'));
    expect(lines.findIndex((l) => l.includes('rmdir /s /q'))).toBeGreaterThan(lines.indexOf('sc delete NxGen >nul 2>&1'));
    const destructive = script.split('\r\n').filter((l) => /rmdir|del |reg delete/.test(l));
    expect(destructive.some((l) => l.includes('ProgramData\\NxGen'))).toBe(false);
  });

  it('refuses a drive root, a folder that is not NxGen, and a data folder inside the program folder', () => {
    expect(refusal(plan, present)).toBeNull();
    expect(refusal({ ...plan, appDir: 'C:\\' }, present)).toMatch(/drive root/);
    expect(refusal(plan, () => false)).toMatch(/does not look like/);
    expect(refusal({ ...plan, dataDir: 'C:\\Program Files\\NxGen\\data' }, present)).toMatch(/inside the program folder/);
  });
});
