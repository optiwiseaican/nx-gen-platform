/**
 * Types shared by the Smart Installer's main process and its wizard screens
 * (docs/smart-installer-plan.md). The screens import types only.
 */

export type CheckStatus = 'PASS' | 'WARNING' | 'FAIL' | 'INFO';
export type CheckGroup = 'SYSTEM' | 'SOFTWARE' | 'SECURITY' | 'ENVIRONMENT';

export interface CheckResult {
  id: string;
  group: CheckGroup;
  label: string;
  status: CheckStatus;
  /** What was found, e.g. "Windows 11 Pro 64-bit". */
  value: string;
  /** Why it got this status, or what the installer will do about it. */
  detail?: string;
  /** PASS with an action pending: a prerequisite the installer will install. */
  action?: 'WILL_INSTALL' | 'ALREADY_INSTALLED';
}

export interface ScanProgress {
  /** Checks run so far, including the current one. */
  done: number;
  total: number;
  currentId: string;
  currentLabel: string;
  results: CheckResult[];
}

export interface ScanResult {
  startedAt: string;
  finishedAt: string;
  results: CheckResult[];
  /** Overall verdict of the readiness summary. */
  readiness: 'READY' | 'READY_WITH_WARNINGS' | 'BLOCKED';
  blocking: number;
  warnings: number;
  /** Components the installer will install (prerequisites screen). */
  prerequisites: Prerequisite[];
}

export interface Prerequisite {
  id: string;
  component: string;
  status: 'NOT_INSTALLED' | 'INSTALLED' | 'OPTIONAL';
  action: 'INSTALL' | 'ALREADY_INSTALLED' | 'SKIP';
  detail?: string;
}

export type InstallationType = 'NEW' | 'REPAIR' | 'UPGRADE';
export type DeploymentType = 'STANDALONE' | 'SERVER' | 'CLIENT' | 'ACQUISITION_NODE';

export interface Locations {
  application: string;
  data: string;
  backup: string;
}

export type LocationKey = keyof Locations;

export interface LocationCheck {
  key: LocationKey;
  path: string;
  status: CheckStatus;
  detail: string;
  requiredBytes: number;
  recommendedBytes: number | null;
  availableBytes: number | null;
  fileSystem: string | null;
  driveType: string | null;
}

export interface LocationReport {
  checks: LocationCheck[];
  ok: boolean;
}

export interface ExistingInstallation {
  version: string | null;
  installDir: string | null;
  dataDir: string | null;
  /** How it was installed: the standard setup of 2.0.0, or a Smart Installer run. */
  installedBy: 'STANDARD_SETUP' | 'SMART_INSTALLER' | 'UNKNOWN';
  platformInstanceId: string | null;
  /** Its entry under HKLM …\Uninstall (Windows "Apps"), removed when it is upgraded. */
  registryKey?: string | null;
  /** The data folder exists but no program does (reinstall after removal). */
  dataOnly: boolean;
}

export interface VerificationRow {
  label: string;
  value: string;
  status: CheckStatus;
  detail?: string;
}

export interface PackageVerification {
  publisher: VerificationRow;
  version: VerificationRow;
  signature: VerificationRow;
  integrity: VerificationRow;
  manifest: VerificationRow;
  ok: boolean;
  /** A development build has no package at all. */
  development: boolean;
}

export interface PlanStep {
  number: number;
  label: string;
  detail?: string;
}

export interface InstallationPlan {
  steps: PlanStep[];
  willNot: string[];
}

export interface InstallerChoices {
  installationType: InstallationType;
  deploymentType: DeploymentType;
  locations: Locations;
  /** Install the IDS camera software when the package carries it. */
  installCamera: boolean;
}

export interface InstallerContext {
  productName: string;
  version: string;
  buildNumber: string;
  publisher: string;
  installationId: string;
  platform: NodeJS.Platform;
  /** The package being installed: null in development (nothing to install from). */
  packageDir: string | null;
  payloadBytes: number;
  defaults: Locations;
  existing: ExistingInstallation | null;
  /** Steps that this build can run (later steps are shown locked). */
  availableSteps: number;
}

/** The typed bridge the wizard screens see as `window.installer`. */
export interface InstallerApi {
  getContext(): Promise<InstallerContext>;
  verifyPackage(): Promise<PackageVerification>;
  checkLocations(locations: Locations): Promise<LocationReport>;
  browseFolder(current: string, title: string): Promise<string | null>;
  scan(choices: InstallerChoices): Promise<ScanResult>;
  onScanProgress(listener: (p: ScanProgress) => void): () => void;
  exportReadiness(scan: ScanResult, choices: InstallerChoices): Promise<string | null>;
  plan(choices: InstallerChoices, scan: ScanResult): Promise<InstallationPlan>;
  quit(): Promise<void>;
}

// ---- Screens 9–12: installing, verification, evidence, complete ---------------------------------

export type StepState = 'PENDING' | 'RUNNING' | 'DONE' | 'WARNING' | 'SKIPPED' | 'FAILED';

export interface InstallStep {
  id: string;
  label: string;
  state: StepState;
  /** What was done, or why it failed. */
  detail?: string;
}

export interface InstallProgress {
  state: 'RUNNING' | 'DONE' | 'FAILED';
  steps: InstallStep[];
  startedAt: string;
  finishedAt: string | null;
  warnings: number;
  errors: number;
  /** The failed step's message. */
  error?: string;
  /** After a failure: what this run had created was removed again (records are never removed). */
  rolledBack?: boolean;
  logFile: string | null;
}

export interface VerificationItem {
  label: string;
  status: CheckStatus;
  detail?: string;
  /** How it was checked, what was expected and what was found: recorded in the evidence reports. */
  method?: string;
  expected?: string;
  actual?: string;
}

export interface VerificationGroup {
  id: 'FILES' | 'DATABASE' | 'SECURITY' | 'SERVICES';
  title: string;
  items: VerificationItem[];
}

export interface InstallationVerificationReport {
  verifiedAt: string;
  groups: VerificationGroup[];
  result: 'PASS' | 'PASS_WITH_WARNING' | 'FAIL';
  platformInstanceId: string | null;
}

export interface EvidenceFile {
  file: string;
  title: string;
  size: number;
  sha256: string;
}

export interface EvidencePackage {
  dir: string;
  files: EvidenceFile[];
  /** Every file re-read from disk and compared with the evidence manifest. */
  integrity: 'VERIFIED' | 'FAILED';
}

export interface InstallerApi2 {
  install(choices: InstallerChoices, scan: ScanResult): Promise<InstallProgress>;
  onInstallProgress(listener: (p: InstallProgress) => void): () => void;
  verifyInstallation(): Promise<InstallationVerificationReport>;
  generateEvidence(): Promise<EvidencePackage>;
  /** Copies the evidence folder to a folder the user picks (a USB stick); the new folder's path. */
  exportEvidence(): Promise<string | null>;
  /** Asks where to save the readable report, opens it; the path, or null when cancelled. */
  openInstallationReport(): Promise<string | null>;
  /** Saves the activation key for NxGen's first start; an error message when the key is malformed. */
  saveActivationKey(key: string): Promise<string | null>;
  /** Stops what the installer started, optionally opens NxGen, and closes the installer. */
  finish(startNxGen: boolean): Promise<void>;
}
