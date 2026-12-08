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

const esc = (v: unknown) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The installation report as one page a person can read, print or send (the JSON documents stay the evidence). */
export function installationReportHtml(i: Omit<EvidenceInput, 'dataDir' | 'journal' | 'components' | 'scan'> & { evidenceDir?: string | null }): string {
  const result = i.verification.result;
  const tone = (s: string) => (s === 'PASS' || s === 'DONE' ? 'pass' : s === 'FAIL' || s === 'FAILED' ? 'fail' : s === 'WARNING' || s === 'PASS_WITH_WARNING' ? 'warn' : 'info');
  const facts: [string, unknown][] = [
    ['Installation ID', i.installationId],
    ['Platform Instance', i.verification.platformInstanceId ?? 'Not created'],
    ['Product', `${i.product} ${i.version} (build ${i.buildNumber})`],
    ['Publisher', i.publisher],
    ['Computer', os.hostname()],
    ['Installed by (Windows user)', os.userInfo().username],
    ['Installation type', i.choices.installationType],
    ['Deployment type', i.choices.deploymentType],
    ['Started', i.progress.startedAt],
    ['Finished', i.progress.finishedAt ?? ''],
    ['Verified', i.verification.verifiedAt],
    ...Object.entries(i.choices.locations).map(([k, v]): [string, unknown] => [`Location: ${k}`, v]),
    ...(i.evidenceDir ? [['Evidence package', i.evidenceDir] as [string, unknown]] : []),
  ];
  const steps = i.progress.steps.map((s) => `<tr><td>${esc(s.label)}</td><td class="${tone(s.state)}">${esc(s.state)}</td><td>${esc(s.detail)}</td></tr>`).join('');
  const groups = i.verification.groups
    .map(
      (g) =>
        `<h2>Verification: ${esc(g.title)}</h2><table><tr><th>Check</th><th>Result</th><th>Method</th><th>Expected</th><th>Found</th></tr>${g.items
          .map((c) => `<tr><td>${esc(c.label)}</td><td class="${tone(c.status)}">${esc(c.status)}</td><td>${esc(c.method)}</td><td>${esc(c.expected)}</td><td>${esc(c.actual ?? c.detail)}</td></tr>`)
          .join('')}</table>`,
    )
    .join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>NxGen Installation Report ${esc(i.installationId)}</title><style>
body{font:14px/1.45 "Segoe UI",Arial,sans-serif;color:#14213d;margin:32px auto;max-width:1000px;padding:0 24px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:15px;margin:28px 0 8px}
table{border-collapse:collapse;width:100%}th,td{border:1px solid #d9dee8;padding:6px 8px;text-align:left;vertical-align:top;word-break:break-word}
th{background:#f2f4f8;font-size:12px}td:first-child{width:24%}
.pass{color:#0a7a45;font-weight:700}.fail{color:#c62828;font-weight:700}.warn{color:#a15c00;font-weight:700}.info{color:#5b6475}
.result{font-size:18px;margin:8px 0 20px}footer{margin-top:32px;font-size:12px;color:#5b6475}
</style></head><body>
<h1>NxGen Installation Report</h1>
<p class="result">Overall verification result: <span class="${tone(result)}">${esc(result.replace(/_/g, ' '))}</span></p>
<table>${facts.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('')}</table>
<h2>Installation steps</h2><table><tr><th>Step</th><th>State</th><th>Detail</th></tr>${steps}</table>
${groups}
<footer>Generated ${esc((i.now ?? new Date()).toISOString())} by the NxGen Smart Installer. The signed-off evidence is the set of JSON documents in the evidence package; this page is a readable copy.</footer>
</body></html>
`;
}
