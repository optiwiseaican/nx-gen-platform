/**
 * The installation evidence (screen 11, docs/smart-installer-plan.md §6.4): one JSON document per report
 * in <data>/installation/<installation id>/, and an evidence manifest with every document's SHA-256.
 * "Integrity verified" means the documents were read back from disk and matched that manifest.
 * (PDF copies for the IQ binder and a signature with the Platform Instance key are not built yet.)
 */
import { createHash } from 'crypto';
import { cpSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { EvidenceFile, EvidencePackage, InstallationVerificationReport, InstallerChoices, InstallProgress, ScanResult } from './types';

export const EVIDENCE_MANIFEST = 'evidence-manifest.json';

export interface EvidenceInput {
  dataDir: string;
  installationId: string;
  product: string;
  version: string;
  buildNumber: string;
  publisher: string;
  choices: InstallerChoices;
  scan: ScanResult;
  progress: InstallProgress;
  verification: InstallationVerificationReport;
  journal: { at: string; line: string }[];
  /** The package manifest's file list as installed (null when the package had none). */
  components: { path: string; size: number; sha256: string }[] | null;
  now?: Date;
}

const sha256 = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

export const evidenceDir = (dataDir: string, installationId: string) => path.join(dataDir, 'installation', installationId);

export function writeEvidence(i: EvidenceInput): EvidencePackage {
  const dir = evidenceDir(i.dataDir, i.installationId);
  mkdirSync(dir, { recursive: true });
  const generatedAt = (i.now ?? new Date()).toISOString();
  const head = (report: string) => ({ report, installationId: i.installationId, platformInstanceId: i.verification.platformInstanceId, product: i.product, version: i.version, buildNumber: i.buildNumber, publisher: i.publisher, computer: os.hostname(), generatedAt });
  const group = (id: string) => i.verification.groups.find((g) => g.id === id)?.items ?? [];
  const byGroup = (g: string) => i.scan.results.filter((r) => r.group === g);

  const documents: [string, string, object][] = [
    ['system-readiness-report.json', 'System Readiness Report', { ...head('NxGen System Readiness Report'), readiness: i.scan.readiness, blocking: i.scan.blocking, warnings: i.scan.warnings, scannedAt: i.scan.finishedAt, checks: i.scan.results }],
    [
      'installation-report.json',
      'Installation Report',
      {
        ...head('NxGen Installation Report'),
        installationType: i.choices.installationType,
        deploymentType: i.choices.deploymentType,
        locations: i.choices.locations,
        installedBy: { windowsUser: os.userInfo().username, actor: 'SYSTEM_INSTALLER' },
        startedAt: i.progress.startedAt,
        finishedAt: i.progress.finishedAt,
        warnings: i.progress.warnings,
        errors: i.progress.errors,
        steps: i.progress.steps,
        verification: i.verification.result,
        verifiedAt: i.verification.verifiedAt,
      },
    ],
    ['environment-baseline.json', 'Environment Baseline', { ...head('NxGen Environment Baseline'), operatingSystem: `${os.type()} ${os.release()} ${os.arch()}`, system: byGroup('SYSTEM'), environment: byGroup('ENVIRONMENT'), security: byGroup('SECURITY') }],
    ['installed-component-manifest.json', 'Installed Component Manifest', { ...head('NxGen Installed Component Manifest'), prerequisites: i.scan.prerequisites, software: byGroup('SOFTWARE'), files: i.components ?? 'The package carried no manifest' }],
    ['file-verification-report.json', 'File Verification Report', { ...head('NxGen File Verification Report'), checks: group('FILES') }],
    ['service-verification-report.json', 'Service Verification Report', { ...head('NxGen Service Verification Report'), checks: group('SERVICES') }],
    ['database-verification-report.json', 'Database Verification Report', { ...head('NxGen Database Verification Report'), checks: group('DATABASE') }],
    ['security-baseline-report.json', 'Security Baseline Report', { ...head('NxGen Security Baseline Report'), checks: group('SECURITY'), computerSecurity: byGroup('SECURITY') }],
    ['installation-journal.json', 'Installation Journal', { ...head('NxGen Installation Journal'), entries: i.journal }],
  ];

  const files: EvidenceFile[] = [];
  for (const [file, title, content] of documents) {
    const full = path.join(dir, file);
    writeFileSync(full, `${JSON.stringify(content, null, 2)}\n`);
    files.push({ file, title, size: statSync(full).size, sha256: sha256(full) });
  }
  const manifestPath = path.join(dir, EVIDENCE_MANIFEST);
  writeFileSync(manifestPath, `${JSON.stringify({ ...head('NxGen Evidence Manifest'), algorithm: 'SHA-256', files }, null, 2)}\n`);
  const all = [...files, { file: EVIDENCE_MANIFEST, title: 'Evidence Manifest', size: statSync(manifestPath).size, sha256: sha256(manifestPath) }];
  return { dir, files: all, integrity: verifyEvidence(dir) ? 'VERIFIED' : 'FAILED' };
}

/** Re-reads every document and compares it with the evidence manifest. */
export function verifyEvidence(dir: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(path.join(dir, EVIDENCE_MANIFEST), 'utf8')) as { files: EvidenceFile[] };
    return manifest.files.length > 0 && manifest.files.every((f) => statSync(path.join(dir, f.file)).size === f.size && sha256(path.join(dir, f.file)) === f.sha256);
  } catch {
    return false;
  }
}

/** Copies the evidence folder into a folder the user picked (a USB stick); returns the new folder. */
export function exportEvidence(dir: string, targetParent: string, installationId: string): string {
  const target = path.join(targetParent, `NxGen-Installation-Evidence-${installationId}`);
  cpSync(dir, target, { recursive: true });
  if (!verifyEvidence(target)) throw new Error(`The copy in ${target} does not match the evidence manifest`);
  return target;
}
