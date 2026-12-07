/**
 * What the Smart Installer asks the computer. Every check in checks.ts and locations.ts goes through
 * this interface, so the limits are unit-tested with a fake host; windows-host.ts implements it.
 */
import type { ExistingInstallation } from './types';

export interface OsInfo {
  name: string;
  version: string;
  /** Windows build number (19045 = Windows 10 22H2, 22000+ = Windows 11); null elsewhere. */
  build: number | null;
  arch: string;
  bits: 32 | 64;
}

export interface CpuInfo {
  model: string;
  logicalCores: number;
  arch: string;
}

export interface TimeInfo {
  synchronized: boolean | null;
  source: string | null;
  /** Clock offset from the time source, seconds; null when unknown. */
  offsetSeconds: number | null;
}

export interface PowerInfo {
  /** Minutes until sleep on AC power; 0 = never; null = unknown. */
  sleepOnAcMinutes: number | null;
}

export interface SecurityInfo {
  antivirus: { name: string; enabled: boolean | null }[];
  firewallEnabled: boolean | null;
  endpointProtection: string[];
}

export interface PortInfo {
  free: boolean;
  owner: string | null;
}

export interface SerialAdapter {
  path: string;
  description: string;
}

export interface ComponentInfo {
  installed: boolean | null;
  version: string | null;
  /** The name Windows lists it under, when that says more than the component's own name. */
  name?: string | null;
}

export type DriveType = 'FIXED' | 'REMOVABLE' | 'NETWORK' | 'UNKNOWN';

export interface VolumeInfo {
  /** The volume's root, e.g. "C:\" or "/". */
  root: string;
  fileSystem: string | null;
  driveType: DriveType;
  freeBytes: number;
  totalBytes: number;
  writable: boolean;
}

export interface Host {
  platform: NodeJS.Platform;
  os(): Promise<OsInfo>;
  cpu(): Promise<CpuInfo>;
  memory(): Promise<{ totalBytes: number }>;
  /** Running with administrator rights; null when it cannot be told. */
  elevated(): Promise<boolean | null>;
  pendingRestart(): Promise<boolean | null>;
  time(): Promise<TimeInfo>;
  power(): Promise<PowerInfo>;
  security(): Promise<SecurityInfo>;
  port(port: number): Promise<PortInfo>;
  serialAdapters(): Promise<SerialAdapter[]>;
  idsPeak(): Promise<ComponentInfo>;
  vcRuntime(): Promise<ComponentInfo>;
  /** Whether the package being installed carries the IDS camera software. */
  idsPeakBundled(): Promise<boolean>;
  existingNxGen(): Promise<ExistingInstallation | null>;
  /** The volume a path is (or would be) on; null when the path's drive does not exist. */
  volume(path: string): Promise<VolumeInfo | null>;
}
