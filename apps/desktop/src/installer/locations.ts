/**
 * Installation locations (screen 4): defaults per platform and the checks on the folders the
 * user chooses. Pure given a Host.
 */
import * as path from 'path';
import type { Host, VolumeInfo } from './host';
import type { ExistingInstallation, InstallationType, LocationCheck, LocationKey, LocationReport, Locations } from './types';

/** Path rules of the computer being installed, not of the computer running the tests. */
const rules = (platform: NodeJS.Platform) => (platform === 'win32' ? path.win32 : path.posix);

export const GB = 1024 ** 3;
export const MB = 1024 ** 2;

export const LIMITS = {
  /** Free space on the application drive: the payload twice (extraction + install). */
  applicationFreeFactor: 2,
  applicationFreeMinExtraBytes: 500 * MB,
  dataRecommendedBytes: 100 * GB,
  dataMinBytes: 20 * GB,
  backupRecommendedBytes: 50 * GB,
};

/** Folders that a sync client would upload or rewrite under NxGen: never for regulated data. */
const CLOUD_FOLDERS = /(^|[\\/])(OneDrive[^\\/]*|Dropbox|Google Drive|iCloud Drive|Box)([\\/]|$)/i;

export function defaultLocations(platform: NodeJS.Platform, env: NodeJS.ProcessEnv = process.env, home = ''): Locations {
  const { join } = rules(platform);
  if (platform === 'win32') {
    const programFiles = env.ProgramFiles || 'C:\\Program Files';
    const programData = env.ProgramData || 'C:\\ProgramData';
    return { application: join(programFiles, 'NxGen'), data: join(programData, 'NxGen'), backup: join(programData, 'NxGen', 'backups') };
  }
  if (platform === 'darwin') {
    const support = join(home, 'Library', 'Application Support', 'NxGen');
    return { application: '/Applications/NxGen.app', data: support, backup: join(support, 'backups') };
  }
  return { application: '/opt/nxgen', data: '/var/lib/nxgen', backup: '/var/lib/nxgen/backups' };
}

const LABEL: Record<LocationKey, string> = { application: 'NxGen application', data: 'NxGen controlled data', backup: 'NxGen backup location' };

const normalized = (p: string, platform: NodeJS.Platform) => {
  const n = rules(platform).normalize(p).replace(/[\\/]+$/, '');
  return platform === 'win32' ? n.toLowerCase() : n;
};
const isInside = (child: string, parent: string, platform: NodeJS.Platform) => {
  const c = normalized(child, platform);
  const p = normalized(parent, platform);
  return c === p || c.startsWith(p + rules(platform).sep);
};

export function fmtBytes(bytes: number | null): string {
  if (bytes === null) return '—';
  if (bytes >= GB) return `${(bytes / GB).toFixed(bytes >= 10 * GB ? 0 : 1)} GB`;
  return `${Math.round(bytes / MB)} MB`;
}

/**
 * Checks each chosen folder: a real local fixed disk with a filesystem that keeps permissions,
 * enough room, writable, and sensible relative to the other folders.
 */
export async function checkLocations(
  host: Host,
  locations: Locations,
  payloadBytes: number,
  installationType: InstallationType,
  existing: ExistingInstallation | null,
): Promise<LocationReport> {
  const checks: LocationCheck[] = [];
  const volumes: Partial<Record<LocationKey, VolumeInfo | null>> = {};
  for (const key of ['application', 'data', 'backup'] as LocationKey[]) {
    const target = locations[key];
    const required = key === 'application' ? payloadBytes * LIMITS.applicationFreeFactor : key === 'data' ? LIMITS.dataMinBytes : 0;
    const recommended = key === 'application' ? null : key === 'data' ? LIMITS.dataRecommendedBytes : LIMITS.backupRecommendedBytes;
    const base: Omit<LocationCheck, 'status' | 'detail'> = { key, path: target, requiredBytes: required, recommendedBytes: recommended, availableBytes: null, fileSystem: null, driveType: null };
    const fail = (detail: string) => checks.push({ ...base, status: 'FAIL', detail });
    const warn = (detail: string, vol?: VolumeInfo) => checks.push({ ...base, status: 'WARNING', detail, ...volumeFields(vol) });
    const pass = (detail: string, vol: VolumeInfo) => checks.push({ ...base, status: 'PASS', detail, ...volumeFields(vol) });

    if (!target || !rules(host.platform).isAbsolute(target)) {
      fail('Enter a full path, for example C:\\NxGenData.');
      continue;
    }
    if (/^\\\\/.test(target)) {
      fail('A network share cannot hold NxGen: the database and audit trail need a local disk.');
      continue;
    }
    if (CLOUD_FOLDERS.test(target)) {
      fail('This folder is synchronised to a cloud service (OneDrive, Dropbox, …), which rewrites files behind NxGen’s back.');
      continue;
    }
    if (key !== 'application' && isInside(target, locations.application, host.platform)) {
      fail(`${LABEL[key]} must not be inside the application folder: removing or upgrading the program would touch it.`);
      continue;
    }
    if (key === 'application' && isInside(target, locations.data, host.platform)) {
      fail('The application folder must not be inside the data folder.');
      continue;
    }
    if ((installationType === 'UPGRADE' || installationType === 'REPAIR') && key === 'data' && existing?.dataDir && normalized(existing.dataDir, host.platform) !== normalized(target, host.platform)) {
      fail(`An ${installationType === 'UPGRADE' ? 'upgrade' : 'repair'} keeps the existing data folder: ${existing.dataDir}.`);
      continue;
    }
    const vol = await host.volume(target);
    volumes[key] = vol;
    if (!vol) {
      fail('The drive does not exist on this computer.');
      continue;
    }
    if (vol.driveType === 'NETWORK') {
      fail('A network drive cannot hold NxGen: the database and audit trail need a local disk.');
      continue;
    }
    if (vol.driveType === 'REMOVABLE' && key !== 'backup') {
      fail('A removable drive cannot hold NxGen: it must be present whenever NxGen runs.');
      continue;
    }
    if (host.platform === 'win32' && vol.fileSystem && vol.fileSystem.toUpperCase() !== 'NTFS' && vol.fileSystem.toUpperCase() !== 'REFS') {
      fail(`${vol.fileSystem} cannot keep file permissions; NxGen needs an NTFS drive.`);
      continue;
    }
    if (!vol.writable) {
      fail('This drive is not writable.');
      continue;
    }
    if (key === 'application') {
      if (vol.freeBytes < payloadBytes + LIMITS.applicationFreeMinExtraBytes) {
        fail(`Not enough free space: ${fmtBytes(vol.freeBytes)} available, ${fmtBytes(payloadBytes + LIMITS.applicationFreeMinExtraBytes)} needed.`);
        continue;
      }
      pass(`${fmtBytes(vol.freeBytes)} available.`, vol);
    } else if (key === 'data') {
      if (vol.freeBytes < LIMITS.dataMinBytes) {
        fail(`Not enough free space for laboratory data: ${fmtBytes(vol.freeBytes)} available, at least ${fmtBytes(LIMITS.dataMinBytes)} needed.`);
        continue;
      }
      if (vol.freeBytes < LIMITS.dataRecommendedBytes) warn(`${fmtBytes(vol.freeBytes)} available; ${fmtBytes(LIMITS.dataRecommendedBytes)} or more is recommended for years of records.`, vol);
      else pass(`${fmtBytes(vol.freeBytes)} available.`, vol);
    } else {
      const dataVol = volumes.data;
      if (dataVol && dataVol.root === vol.root) warn(`Same disk as the data folder (${vol.root}): a disk failure would lose the data and its backups together. A second disk or a network backup target set up later in NxGen is safer.`, vol);
      else if (vol.freeBytes < LIMITS.backupRecommendedBytes) warn(`${fmtBytes(vol.freeBytes)} available; ${fmtBytes(LIMITS.backupRecommendedBytes)} or more is recommended.`, vol);
      else pass(`${fmtBytes(vol.freeBytes)} available on a separate disk.`, vol);
    }
  }
  return { checks, ok: checks.every((c) => c.status !== 'FAIL') };
}

const volumeFields = (vol?: VolumeInfo) => (vol ? { availableBytes: vol.freeBytes, fileSystem: vol.fileSystem, driveType: vol.driveType } : {});

/** Upgrade and repair keep the existing folders; the user may still move the backup folder. */
const platformOf = (p: string): NodeJS.Platform => (/^[A-Za-z]:[\\/]/.test(p) ? 'win32' : 'linux');
export function lockedLocations(defaults: Locations, type: InstallationType, existing: ExistingInstallation | null): Locations {
  if (type === 'NEW' || !existing) return defaults;
  return {
    application: existing.installDir ?? defaults.application,
    data: existing.dataDir ?? defaults.data,
    backup: existing.dataDir ? rules(platformOf(existing.dataDir)).join(existing.dataDir, 'backups') : defaults.backup,
  };
}
