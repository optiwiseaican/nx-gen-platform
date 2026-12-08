import { useEffect, useRef, useState } from 'react';
import type { CheckResult, EvidencePackage, InstallationPlan, InstallationVerificationReport, InstallerChoices, InstallerContext, InstallProgress, LocationReport, Locations, PackageVerification, ScanProgress, ScanResult } from './api';
import { api } from './api';
import { Badge, Button, Callout, Card, fmtGB, Progress, Radio, Row, StatusBadge, StatusIcon, toneOf } from './ui';

export const STEPS = ['Welcome', 'Installer Verification', 'Deployment Type', 'Installation Location', 'System Scan', 'System Readiness', 'Prerequisites', 'Installation Plan', 'Installing NxGen', 'Verification', 'Installation Evidence', 'Complete'];

export function Title({ children, sub }: { children: React.ReactNode; sub?: React.ReactNode }) {
  return (
    <div className="mb-4">
      <h2 className="text-xl font-extrabold text-ink">{children}</h2>
      {sub && <p className="text-sm text-muted">{sub}</p>}
    </div>
  );
}

// 1 ---------------------------------------------------------------------------
export function Welcome({ ctx, choices, onChoices }: { ctx: InstallerContext; choices: InstallerChoices; onChoices: (c: InstallerChoices) => void }) {
  const ex = ctx.existing;
  const installed = !!ex && !ex.dataOnly;
  const set = (installationType: InstallerChoices['installationType']) => onChoices({ ...choices, installationType });
  return (
    <div className="grid gap-5">
      <div className="text-center">
        <h2 className="text-xl font-extrabold text-ink">Welcome to NxGen Smart Installer</h2>
        <p className="text-sm text-muted">Secure Deployment &amp; Environment Verification</p>
        <p className="mt-4 text-4xl font-extrabold tracking-tight">
          <span className="text-navy">Nx</span>
          <span className="text-brand">Gen</span>
        </p>
        <p className="text-sm font-bold text-ink">Platform Version {ctx.version}</p>
        {ctx.buildNumber !== 'dev' && <p className="text-xs text-muted">Build {ctx.buildNumber}</p>}
      </div>
      <p className="mx-auto max-w-lg text-center text-sm text-muted">This installer will guide you through the secure installation of NxGen Platform and verify that your system is ready for a validated deployment.</p>
      <ul className="mx-auto grid max-w-md gap-1.5 text-sm">
        {['Check this computer', 'Verify required software', 'Install prerequisites', 'Install NxGen Platform', 'Verify installation', 'Generate installation evidence'].map((t) => (
          <li key={t} className="flex items-center gap-2">
            <StatusIcon tone="pass" className="h-4 w-4" /> {t}
          </li>
        ))}
      </ul>
      <div>
        <p className="mb-2 text-sm font-bold text-ink">Installation Type</p>
        <div className="grid gap-2 sm:grid-cols-3">
          <Radio checked={choices.installationType === 'NEW'} disabled={installed} onSelect={() => set('NEW')} title="New Installation" badge={<Badge tone="info">Recommended</Badge>}>
            {installed ? 'NxGen is already installed on this computer.' : ex?.dataOnly ? 'An earlier data folder was found and will be reused.' : 'Install NxGen on this computer for the first time.'}
          </Radio>
          <Radio checked={false} disabled onSelect={() => set('REPAIR')} title="Repair Existing Installation">
            {installed ? 'Not in this build of the Smart Installer yet.' : 'No installation to repair.'}
          </Radio>
          <Radio checked={choices.installationType === 'UPGRADE'} disabled={!installed} onSelect={() => set('UPGRADE')} title="Upgrade Existing Installation">
            {installed ? `Replace NxGen ${ex!.version ?? ''} with this build; records are backed up and kept.` : 'No installation to upgrade.'}
          </Radio>
        </div>
        {installed && (
          <div className="mt-3">
            <Callout tone="info" title={`NxGen ${ex!.version ?? ''} is already installed on this computer.`}>
              The setup will copy the database and data to the backup folder, remove the earlier program and install this build in its place. Your records in {ex!.dataDir ?? 'the data folder'} are kept. Close NxGen before you continue.
            </Callout>
          </div>
        )}
      </div>
    </div>
  );
}

// 2 ---------------------------------------------------------------------------
export function Verification({ v }: { v: PackageVerification | null }) {
  if (!v)
    return (
      <div>
        <Title>Verifying NxGen Installation Package</Title>
        <p className="flex items-center gap-2 text-sm text-muted">
          <StatusIcon tone="progress" /> Checking the signature and every file of the package…
        </p>
      </div>
    );
  const rows = [v.publisher, v.version, v.signature, v.integrity, v.manifest];
  return (
    <div>
      <Title>Verifying NxGen Installation Package</Title>
      <Card>
        {rows.map((r) => (
          <Row key={r.label} label={r.label} value={r.value} detail={r.detail} right={<StatusBadge r={{ status: r.status }} />} />
        ))}
      </Card>
      <div className="mt-4">
        {v.development ? (
          <Callout tone="warn" title="Development preview">The installer is running from the repository, not from a release package, so there is nothing to verify. A release build carries a signed manifest.</Callout>
        ) : v.ok ? (
          <Callout tone="pass" title="Installation package verified successfully.">The package is trusted and safe to install.{v.signature.status === 'WARNING' ? ' The setup program itself is not code-signed yet; the contents were verified against the signed manifest.' : ''}</Callout>
        ) : (
          <Callout tone="fail" title="The installation package could not be verified.">Do not install from it. Get the package again from Crescent Scientific or check its SHA-256 against the release note.</Callout>
        )}
      </div>
    </div>
  );
}

// 3 ---------------------------------------------------------------------------
export function Deployment({ choices, onChoices }: { choices: InstallerChoices; onChoices: (c: InstallerChoices) => void }) {
  return (
    <div>
      <Title>Select Deployment Type</Title>
      <label className={`block cursor-pointer rounded-md border-2 p-4 ${choices.deploymentType === 'STANDALONE' ? 'border-brand bg-brand-50' : 'border-line bg-white'}`}>
        <div className="flex items-start gap-3">
          <input type="radio" className="mt-1 accent-brand" checked={choices.deploymentType === 'STANDALONE'} onChange={() => onChoices({ ...choices, deploymentType: 'STANDALONE' })} />
          <div className="min-w-0 flex-1">
            <p className="font-bold text-ink">Standalone Laboratory Workstation</p>
            <p className="text-sm text-muted">NxGen Platform with local database and all compliance services will be installed on this computer.</p>
            <ul className="mt-2 grid gap-1 text-xs text-muted">
              <li className="flex items-center gap-2"><StatusIcon tone="pass" className="h-3.5 w-3.5" /> Works fully offline after installation</li>
              <li className="flex items-center gap-2"><StatusIcon tone="pass" className="h-3.5 w-3.5" /> Recommended for single laboratory environments</li>
              <li className="flex items-center gap-2"><StatusIcon tone="pass" className="h-3.5 w-3.5" /> Instruments connect through the USB dongle on this computer</li>
            </ul>
          </div>
          <svg viewBox="0 0 64 48" className="h-12 w-16 shrink-0 text-brand" aria-hidden>
            <rect x="4" y="4" width="56" height="34" rx="4" fill="none" stroke="currentColor" strokeWidth="3" />
            <path d="M24 44h16M32 38v6" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
            <path d="M14 26l8-8 8 6 8-10 8 8" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </div>
      </label>
      <p className="mt-5 mb-2 text-sm font-bold text-ink">
        Other Deployment Options <span className="font-normal text-muted">(Coming Soon)</span>
      </p>
      <div className="grid gap-2">
        {[
          ['NxGen Server', 'Central server installation for multiple clients'],
          ['NxGen Client', 'Client installation for connecting to NxGen Server'],
          ['Acquisition Node', 'Dedicated acquisition and device node'],
        ].map(([t, d]) => (
          <Radio key={t} checked={false} disabled title={t} onSelect={() => undefined}>
            {d}
          </Radio>
        ))}
      </div>
    </div>
  );
}

// 4 ---------------------------------------------------------------------------
const LOCATION_LABEL: Record<keyof Locations, string> = { application: 'NxGen Application', data: 'NxGen Controlled Data', backup: 'NxGen Backup Location' };
const LOCATION_HINT: Record<keyof Locations, string> = { application: 'The program files.', data: 'Laboratory records, the database and the audit trail.', backup: 'Where NxGen writes its backups.' };

export function LocationsScreen({ ctx, choices, report, onChoices }: { ctx: InstallerContext; choices: InstallerChoices; report: LocationReport | null; onChoices: (c: InstallerChoices) => void }) {
  const locked = choices.installationType !== 'NEW';
  const reuse = !!ctx.existing?.dataOnly;
  const set = (key: keyof Locations, value: string) => onChoices({ ...choices, locations: { ...choices.locations, [key]: value } });
  const browse = async (key: keyof Locations) => {
    const picked = await api.browseFolder(choices.locations[key], `Choose the ${LOCATION_LABEL[key].toLowerCase()} folder`);
    if (picked) set(key, picked);
  };
  return (
    <div>
      <Title sub={locked ? `An ${choices.installationType === 'UPGRADE' ? 'upgrade' : 'repair'} keeps the existing folders.` : reuse ? 'The data folder of the earlier installation is reused; its records stay where they are.' : undefined}>Choose Installation Locations</Title>
      <div className="grid gap-3">
        {(['application', 'data', 'backup'] as (keyof Locations)[]).map((key) => {
          const c = report?.checks.find((x) => x.key === key);
          const disabled = (locked && key !== 'backup') || (reuse && key === 'data');
          return (
            <Card key={key}>
              <div className="flex items-start gap-3 p-4">
                <svg viewBox="0 0 24 24" className="mt-1 h-7 w-7 shrink-0 text-warn" aria-hidden>
                  <path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" fill="currentColor" opacity="0.9" />
                </svg>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-bold text-ink">{LOCATION_LABEL[key]}</p>
                  <div className="mt-1 flex gap-2">
                    <input value={choices.locations[key]} disabled={disabled} onChange={(e) => set(key, e.target.value)} spellCheck={false} className="min-w-0 flex-1 rounded-md border border-line bg-white px-3 py-1.5 font-mono text-sm disabled:bg-canvas disabled:text-muted" aria-label={`${LOCATION_LABEL[key]} folder`} />
                    <Button disabled={disabled} onClick={() => void browse(key)}>
                      Browse…
                    </Button>
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
                    <span>{key === 'application' ? `Required: ${fmtGB(c?.requiredBytes ?? ctx.payloadBytes * 2)}` : `Recommended: ${fmtGB(c?.recommendedBytes ?? null)}+`}</span>
                    <span>Available: {fmtGB(c?.availableBytes ?? null)}</span>
                    {c?.fileSystem && <span>{c.fileSystem}</span>}
                    <span className="ml-auto">{c ? <StatusBadge r={{ status: c.status }} /> : <Badge tone="muted">Checking…</Badge>}</span>
                  </div>
                  {c && c.status !== 'PASS' && <p className={`mt-1 text-xs ${c.status === 'FAIL' ? 'text-fail' : 'text-warn'}`}>{c.detail}</p>}
                  {(!c || c.status === 'PASS') && <p className="mt-1 text-xs text-muted">{LOCATION_HINT[key]}</p>}
                </div>
              </div>
            </Card>
          );
        })}
      </div>
      <div className="mt-4">
        <Callout tone="info">NxGen will store your laboratory data, audit trails and system files in the locations above. Records are never stored inside the application folder, so upgrading or removing the program leaves them untouched.</Callout>
      </div>
    </div>
  );
}

// 5 ---------------------------------------------------------------------------
export function Scan({ progress, result }: { progress: ScanProgress | null; result: ScanResult | null }) {
  const total = progress?.total ?? result?.results.length ?? 18;
  const done = result ? result.results.length : (progress?.done ?? 0);
  const pct = Math.round((done / total) * 100);
  const rows: { label: string; r?: CheckResult; state: 'done' | 'current' | 'pending' }[] = [];
  const doneResults = result?.results ?? progress?.results ?? [];
  for (const r of doneResults) rows.push({ label: r.label, r, state: 'done' });
  if (!result && progress && progress.currentId) rows.push({ label: progress.currentLabel, state: 'current' });
  const pendingLabels = ['Operating System', 'Processor', 'Memory', 'Application Storage', 'Data Storage', 'Backup Storage', 'Administrator Rights', 'Windows Firewall', 'Endpoint Protection', 'Network Ports', 'Pending Restart', 'System Time', 'Power Configuration', 'Instrument Adapters', 'Microsoft Visual C++ Runtime', 'NxGen Database Engine', 'IDS Camera Software', 'Previous NxGen Installation'];
  for (const l of pendingLabels.slice(rows.length)) rows.push({ label: l, state: 'pending' });
  return (
    <div>
      <Title>Checking This Computer</Title>
      <div className="mb-3 flex items-center gap-3">
        <span className="text-sm font-bold text-ink">Overall Progress</span>
        <div className="flex-1">
          <Progress value={pct} tone={result ? 'pass' : 'brand'} />
        </div>
        <span className="w-10 text-right text-sm font-bold tabular-nums">{pct}%</span>
      </div>
      <div className="grid gap-4 md:grid-cols-[1fr_15rem]">
        <ul className="grid max-h-[22rem] grid-cols-2 content-start gap-x-6 gap-y-1 overflow-y-auto text-sm">
          {rows.map((row) => (
            <li key={row.label} className="flex items-center gap-2 py-0.5">
              <StatusIcon tone={row.state === 'done' ? toneOf(row.r!.status) : row.state === 'current' ? 'progress' : 'pending'} className="h-4 w-4 shrink-0" />
              <span className={`flex-1 ${row.state === 'pending' ? 'text-muted' : 'text-ink'}`}>{row.label}</span>
              <span className={`text-xs font-bold ${row.state === 'done' ? (row.r!.status === 'PASS' ? 'text-pass' : row.r!.status === 'FAIL' ? 'text-fail' : row.r!.status === 'WARNING' ? 'text-warn' : 'text-brand') : row.state === 'current' ? 'text-brand' : 'text-muted'}`}>
                {row.state === 'done' ? (row.r!.action === 'WILL_INSTALL' ? 'Will install' : row.r!.status === 'INFO' ? 'Info' : row.r!.status.charAt(0) + row.r!.status.slice(1).toLowerCase()) : row.state === 'current' ? 'In progress…' : 'Pending'}
              </span>
            </li>
          ))}
        </ul>
        <div className="flex flex-col items-center justify-center gap-3 rounded-md bg-brand-50 p-4 text-brand">
          <svg viewBox="0 0 64 64" className="h-16 w-16" aria-hidden>
            <rect x="8" y="10" width="48" height="34" rx="4" fill="none" stroke="currentColor" strokeWidth="3" />
            <path d="M16 28h8l4-10 6 20 5-12 4 4h9" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
            <path d="M24 52h16" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
          </svg>
        </div>
      </div>
      <div className="mt-4 rounded-md border border-line bg-canvas px-4 py-3 text-sm">
        <p className="font-bold text-ink">Current Check</p>
        {result ? (
          <p className="text-muted">All {total} checks completed in {Math.max(1, Math.round((Date.parse(result.finishedAt) - Date.parse(result.startedAt)) / 1000))} s.</p>
        ) : (
          <>
            <p className="text-muted">{progress?.currentLabel ? `Checking ${progress.currentLabel.toLowerCase()}…` : 'Starting…'}</p>
            <p className="font-bold text-ink">Please wait. Do not close this window.</p>
          </>
        )}
      </div>
    </div>
  );
}

// 6 ---------------------------------------------------------------------------
export function Readiness({ scan, acknowledged, onAcknowledge }: { scan: ScanResult; acknowledged: boolean; onAcknowledge: (v: boolean) => void }) {
  const group = (g: CheckResult['group']) => scan.results.filter((r) => r.group === g);
  const banner =
    scan.readiness === 'READY'
      ? { tone: 'pass' as const, title: 'READY FOR INSTALLATION', text: 'Your system meets the requirements to install NxGen Platform.' }
      : scan.readiness === 'READY_WITH_WARNINGS'
        ? { tone: 'warn' as const, title: 'READY WITH WARNINGS', text: 'NxGen can be installed. Review the warnings; they will appear in the installation evidence.' }
        : { tone: 'fail' as const, title: 'NOT READY FOR INSTALLATION', text: 'Resolve the blocking issues below, then run the scan again.' };
  const installs = scan.prerequisites.filter((p) => p.action === 'INSTALL').length;
  const Line = ({ r }: { r: CheckResult }) => (
    <li className="flex items-start gap-2 py-1.5">
      <StatusIcon tone={toneOf(r.status)} className="mt-0.5 h-4 w-4 shrink-0" />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-bold text-ink">{r.label}</p>
        <p className="truncate text-xs text-muted" title={r.value}>{r.value}</p>
        {r.status !== 'PASS' && r.detail && <p className={`text-xs ${r.status === 'FAIL' ? 'text-fail' : r.status === 'WARNING' ? 'text-warn' : 'text-muted'}`}>{r.detail}</p>}
      </div>
      <span className={`shrink-0 text-xs font-bold ${r.status === 'PASS' ? 'text-pass' : r.status === 'FAIL' ? 'text-fail' : r.status === 'WARNING' ? 'text-warn' : 'text-brand'}`}>{r.action === 'WILL_INSTALL' ? 'WILL INSTALL' : r.status}</span>
    </li>
  );
  return (
    <div>
      <h2 className="mb-3 text-center text-xl font-extrabold text-ink">System Readiness Summary</h2>
      <div className={`rounded-md border px-4 py-3 text-center ${banner.tone === 'pass' ? 'border-pass/40 bg-pass-50' : banner.tone === 'warn' ? 'border-warn/40 bg-warn-50' : 'border-fail/40 bg-fail-50'}`}>
        <p className={`text-base font-extrabold ${banner.tone === 'pass' ? 'text-pass' : banner.tone === 'warn' ? 'text-warn' : 'text-fail'}`}>{banner.title}</p>
        <p className="text-sm text-muted">{banner.text}</p>
      </div>
      <div className="mt-3 grid gap-3 md:grid-cols-2">
        <div>
          <p className="mb-1 text-[11px] font-bold tracking-wide text-brand uppercase">System</p>
          <ul className="divide-y divide-line rounded-md border border-line bg-white px-3">{group('SYSTEM').map((r) => <Line key={r.id} r={r} />)}</ul>
          <p className="mt-3 mb-1 text-[11px] font-bold tracking-wide text-brand uppercase">Environment</p>
          <ul className="divide-y divide-line rounded-md border border-line bg-white px-3">{group('ENVIRONMENT').map((r) => <Line key={r.id} r={r} />)}</ul>
        </div>
        <div>
          <p className="mb-1 text-[11px] font-bold tracking-wide text-brand uppercase">Required software</p>
          <ul className="divide-y divide-line rounded-md border border-line bg-white px-3">{group('SOFTWARE').map((r) => <Line key={r.id} r={r} />)}</ul>
          <p className="mt-3 mb-1 text-[11px] font-bold tracking-wide text-brand uppercase">Security</p>
          <ul className="divide-y divide-line rounded-md border border-line bg-white px-3">{group('SECURITY').map((r) => <Line key={r.id} r={r} />)}</ul>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-3 rounded-md border border-line bg-canvas px-4 py-2.5 text-sm">
        <span>
          <strong>{installs}</strong> component{installs === 1 ? '' : 's'} will be installed automatically. <strong className={scan.blocking ? 'text-fail' : ''}>{scan.blocking}</strong> blocking issue{scan.blocking === 1 ? '' : 's'}. <strong className={scan.warnings ? 'text-warn' : ''}>{scan.warnings}</strong> warning{scan.warnings === 1 ? '' : 's'}.
        </span>
        {scan.readiness === 'READY_WITH_WARNINGS' && (
          <label className="ml-auto flex cursor-pointer items-center gap-2 font-bold">
            <input type="checkbox" className="accent-brand" checked={acknowledged} onChange={(e) => onAcknowledge(e.target.checked)} /> I have reviewed the warnings
          </label>
        )}
      </div>
    </div>
  );
}

// 7 ---------------------------------------------------------------------------
export function Prerequisites({ scan }: { scan: ScanResult }) {
  const rows = scan.prerequisites;
  const installs = rows.filter((p) => p.action === 'INSTALL');
  return (
    <div>
      <Title sub={installs.length ? 'The following missing components will be installed.' : 'Every required component is already installed.'}>Required Components</Title>
      <table className="w-full overflow-hidden rounded-md border border-line bg-white text-sm">
        <thead className="bg-canvas text-left text-[11px] font-bold tracking-wide text-muted uppercase">
          <tr>
            <th className="px-4 py-2">Component</th>
            <th className="px-4 py-2">Status</th>
            <th className="px-4 py-2 text-right">Action</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {rows.map((p) => (
            <tr key={p.id}>
              <td className="px-4 py-2.5">
                <p className="font-bold text-ink">{p.component}</p>
                {p.detail && <p className="text-xs text-muted">{p.detail}</p>}
              </td>
              <td className="px-4 py-2.5 text-muted">{p.status === 'INSTALLED' ? 'Installed' : p.status === 'NOT_INSTALLED' ? 'Not installed' : 'Optional'}</td>
              <td className={`px-4 py-2.5 text-right font-bold ${p.action === 'INSTALL' ? 'text-brand' : p.action === 'ALREADY_INSTALLED' ? 'text-pass' : 'text-muted'}`}>{p.action === 'INSTALL' ? 'INSTALL' : p.action === 'ALREADY_INSTALLED' ? 'ALREADY INSTALLED' : 'SKIPPED'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mt-4 flex items-start gap-3 rounded-md border border-line bg-white p-4">
        <svg viewBox="0 0 24 24" className="h-8 w-8 shrink-0 text-brand" aria-hidden>
          <rect x="3" y="7" width="18" height="13" rx="2" fill="none" stroke="currentColor" strokeWidth="2" />
          <path d="M8 7V5a4 4 0 0 1 8 0v2M12 11v5M9.5 13.5h5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
        <div className="text-sm">
          <p className="font-bold text-ink">Installation Source</p>
          <p className="text-muted">All required components are included in the verified NxGen installation package. No internet connection is required.</p>
        </div>
      </div>
    </div>
  );
}

// 8 ---------------------------------------------------------------------------
export function Plan({ plan, ctx }: { plan: InstallationPlan | null; ctx: InstallerContext }) {
  if (!plan)
    return (
      <p className="flex items-center gap-2 text-sm text-muted">
        <StatusIcon tone="progress" /> Preparing the installation plan…
      </p>
    );
  const half = Math.ceil(plan.steps.length / 2);
  const col = (steps: typeof plan.steps) => (
    <ol className="grid min-w-0 content-start gap-1.5">
      {steps.map((s) => (
        <li key={s.number} className="flex min-w-0 items-start gap-2 text-sm">
          <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded bg-canvas text-[11px] font-bold text-ink">{s.number}</span>
          <span className="min-w-0">
            <span className="text-ink">{s.label}</span>
            {s.detail && <span className="block truncate text-xs text-muted" title={s.detail}>{s.detail}</span>}
          </span>
        </li>
      ))}
    </ol>
  );
  return (
    <div>
      <h2 className="mb-1 text-center text-xl font-extrabold text-ink">NxGen Installation Plan</h2>
      <p className="mb-4 text-center text-sm text-muted">The installer will perform the following actions.</p>
      <div className="grid gap-x-6 gap-y-2 md:grid-cols-2">
        {col(plan.steps.slice(0, half))}
        {col(plan.steps.slice(half))}
      </div>
      <div className="mt-4 rounded-md border border-brand/30 bg-brand-50 p-4">
        <p className="mb-2 text-sm font-bold text-ink">NxGen WILL NOT:</p>
        <ul className="grid gap-1 text-sm text-muted sm:grid-cols-2">
          {plan.willNot.map((w) => (
            <li key={w} className="flex items-center gap-2">
              <StatusIcon tone="pass" className="h-4 w-4" /> {w}
            </li>
          ))}
        </ul>
      </div>
      {ctx.availableSteps < 9 && (
        <p className="mt-3 text-xs text-muted">This is a preview without an installation package (development run): it stops here. Nothing has been changed on this computer.</p>
      )}
    </div>
  );
}

/** Steps 9–12 need a package to install from (the Windows setup); a development run stops at the plan. */
export function Locked({ step }: { step: number }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-muted">
      <StatusIcon tone="pending" className="h-10 w-10" />
      <p className="font-bold text-ink">{STEPS[step - 1]}</p>
      <p className="text-sm">Available when the installer is started from the NxGen setup on Windows.</p>
    </div>
  );
}

/** Debounced location checking for screen 4. */
export function useLocationReport(choices: InstallerChoices, active: boolean) {
  const [report, setReport] = useState<LocationReport | null>(null);
  const seq = useRef(0);
  useEffect(() => {
    if (!active) return;
    const id = ++seq.current;
    setReport(null);
    const t = setTimeout(() => {
      void api.checkLocations(choices.locations).then((r) => {
        if (seq.current === id) setReport(r);
      });
    }, 350);
    return () => clearTimeout(t);
  }, [choices.locations, active]);
  return report;
}

// 9 ---------------------------------------------------------------------------
const STEP_WORD: Record<InstallProgress['steps'][number]['state'], string> = { PENDING: 'Pending', RUNNING: 'In progress…', DONE: 'Completed', WARNING: 'Warning', SKIPPED: 'Not run', FAILED: 'Failed' };

export function Installing({ progress, started, upgrade }: { progress: InstallProgress | null; started: boolean; upgrade?: boolean }) {
  const [now, setNow] = useState(Date.now());
  const running = !progress || progress.state === 'RUNNING';
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [running]);
  const steps = progress?.steps ?? [];
  const finished = steps.filter((s) => s.state === 'DONE' || s.state === 'WARNING').length;
  const pct = progress?.state === 'DONE' ? 100 : steps.length ? Math.round(((finished + (steps.some((s) => s.state === 'RUNNING') ? 0.5 : 0)) / steps.length) * 100) : 0;
  const startedAt = progress ? Date.parse(progress.startedAt) : now;
  const elapsed = Math.max(0, Math.round(((progress?.finishedAt ? Date.parse(progress.finishedAt) : now) - startedAt) / 1000));
  const clock = `${String(Math.floor(elapsed / 3600)).padStart(2, '0')}:${String(Math.floor((elapsed % 3600) / 60)).padStart(2, '0')}:${String(elapsed % 60).padStart(2, '0')}`;
  const failed = progress?.state === 'FAILED';
  return (
    <div>
      <Title>Installing NxGen Platform</Title>
      <div className="mb-3 flex items-center gap-3">
        <span className="text-sm font-bold text-ink">Overall Progress</span>
        <div className="flex-1">
          <Progress value={pct} tone={failed ? 'brand' : 'pass'} />
        </div>
        <span className="w-10 text-right text-sm font-bold tabular-nums">{pct}%</span>
      </div>
      <dl className="mb-4 grid grid-cols-4 divide-x divide-line rounded-md border border-line bg-white text-sm">
        {[
          ['Started', progress ? new Date(progress.startedAt).toLocaleTimeString() : '—'],
          ['Elapsed time', clock],
          ['Warnings', String(progress?.warnings ?? 0)],
          ['Errors', String(progress?.errors ?? 0)],
        ].map(([k, v]) => (
          <div key={k} className="min-w-0 px-4 py-2">
            <dt className="text-xs text-muted">{k}</dt>
            <dd className={`truncate font-bold tabular-nums ${k === 'Errors' && v !== '0' ? 'text-fail' : k === 'Warnings' && v !== '0' ? 'text-warn' : 'text-ink'}`}>{v}</dd>
          </div>
        ))}
      </dl>
      <ul className="flex min-w-0 flex-col gap-0.5 text-sm">
        {steps.map((s) => (
          <li key={s.id} className="flex items-start gap-2 py-0.5">
            <StatusIcon tone={s.state === 'DONE' ? 'pass' : s.state === 'WARNING' ? 'warn' : s.state === 'FAILED' ? 'fail' : s.state === 'RUNNING' ? 'progress' : 'pending'} className="mt-0.5 h-4 w-4 shrink-0" />
            <span className="min-w-0 flex-1">
              <span className={s.state === 'PENDING' || s.state === 'SKIPPED' ? 'text-muted' : 'text-ink'}>{s.label}</span>
              {s.detail && <span className={`block text-xs ${s.state === 'FAILED' ? 'text-fail' : s.state === 'WARNING' ? 'text-warn' : 'text-muted'} ${s.state === 'DONE' ? 'truncate' : ''}`} title={s.detail}>{s.detail}</span>}
            </span>
            <span className={`shrink-0 text-xs font-bold ${s.state === 'DONE' ? 'text-pass' : s.state === 'WARNING' ? 'text-warn' : s.state === 'FAILED' ? 'text-fail' : s.state === 'RUNNING' ? 'text-brand' : 'text-muted'}`}>{STEP_WORD[s.state]}</span>
          </li>
        ))}
        {!steps.length && (
          <li className="flex items-center gap-2 text-muted">
            <StatusIcon tone="progress" className="h-4 w-4" /> {started ? 'Starting…' : 'Waiting…'}
          </li>
        )}
      </ul>
      <div className="mt-4">
        {failed ? (
          <Callout tone="fail" title="NxGen was not installed.">
            <p>{progress!.error}</p>
            <p className="mt-1">{progress!.rolledBack ? 'What this run had installed (program files, shortcuts, Windows entry) was removed again. The data folder is left as it is; no records were deleted.' : ''}</p>
            {upgrade && progress!.steps.some((s) => s.id === 'OLD_PROGRAM' && s.state === 'DONE') && <p className="mt-1 font-bold text-ink">The earlier NxGen program had already been removed, so NxGen is not installed now. Your records and their backup are intact: fix the cause and run the setup again.</p>}
            {progress!.logFile && <p className="mt-1 font-mono text-xs select-text">Log: {progress!.logFile}</p>}
          </Callout>
        ) : progress?.state === 'DONE' ? (
          <Callout tone="pass" title="NxGen is installed.">{progress.warnings ? `${progress.warnings} warning${progress.warnings === 1 ? '' : 's'} — see the step above. ` : ''}Next, the installation is verified.</Callout>
        ) : (
          <div className="rounded-md border border-line bg-canvas px-4 py-3 text-sm font-bold text-ink">Please wait while NxGen is installed. Do not close this window or switch off the computer.</div>
        )}
      </div>
    </div>
  );
}

// 10 --------------------------------------------------------------------------
export function InstallVerification({ report }: { report: InstallationVerificationReport | null }) {
  if (!report)
    return (
      <div>
        <h2 className="mb-3 text-center text-xl font-extrabold text-ink">Verifying NxGen Installation</h2>
        <p className="flex items-center justify-center gap-2 text-sm text-muted">
          <StatusIcon tone="progress" /> Checking the installed files, the database, security and the services…
        </p>
      </div>
    );
  const verdict = report.result === 'PASS' ? { text: 'PASS', cls: 'text-pass', box: 'border-pass/40 bg-pass-50' } : report.result === 'PASS_WITH_WARNING' ? { text: 'PASS WITH WARNINGS', cls: 'text-warn', box: 'border-warn/40 bg-warn-50' } : { text: 'FAIL', cls: 'text-fail', box: 'border-fail/40 bg-fail-50' };
  return (
    <div>
      <h2 className="mb-3 text-center text-xl font-extrabold text-ink">Verifying NxGen Installation</h2>
      <div className="grid gap-3 md:grid-cols-2">
        {report.groups.map((g) => (
          <div key={g.id}>
            <p className="mb-1 text-[11px] font-bold tracking-wide text-brand uppercase">{g.title}</p>
            <ul className="divide-y divide-line rounded-md border border-line bg-white px-3">
              {g.items.map((i) => (
                <li key={i.label} className="flex items-start gap-2 py-1.5">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm text-ink">{i.label}</p>
                    {i.detail && <p className={`text-xs select-text ${i.status === 'FAIL' ? 'text-fail' : i.status === 'WARNING' ? 'text-warn' : 'truncate text-muted'}`} title={i.detail}>{i.detail}</p>}
                  </div>
                  <span className={`shrink-0 text-xs font-bold ${i.status === 'PASS' ? 'text-pass' : i.status === 'FAIL' ? 'text-fail' : i.status === 'WARNING' ? 'text-warn' : 'text-brand'}`}>{i.status}</span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      <div className={`mt-4 rounded-md border px-4 py-3 text-center ${verdict.box}`}>
        <p className="text-sm font-bold text-ink">Overall Verification Result</p>
        <p className={`text-lg font-extrabold ${verdict.cls}`}>{verdict.text}</p>
        {report.result === 'FAIL' && <p className="text-sm text-muted">NxGen is installed but not verified. The evidence records what failed; send it to Crescent Scientific support.</p>}
      </div>
    </div>
  );
}

// 11 --------------------------------------------------------------------------
export function Evidence({ evidence, exported, onExport }: { evidence: EvidencePackage | null; exported: string | null; onExport: () => void }) {
  if (!evidence)
    return (
      <div>
        <Title>Installation Evidence</Title>
        <p className="flex items-center gap-2 text-sm text-muted">
          <StatusIcon tone="progress" /> Writing the evidence documents…
        </p>
      </div>
    );
  const ok = evidence.integrity === 'VERIFIED';
  return (
    <div>
      <Title sub="NxGen has generated the following evidence.">Installation Evidence</Title>
      <ul className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
        {evidence.files.map((f) => (
          <li key={f.file} className="flex items-center gap-2" title={`${f.file} · SHA-256 ${f.sha256}`}>
            <StatusIcon tone="pass" className="h-4 w-4 shrink-0" /> {f.title}
          </li>
        ))}
      </ul>
      <p className="mt-3 truncate font-mono text-xs text-muted select-text" title={evidence.dir}>{evidence.dir}</p>
      <div className={`mt-4 rounded-md border px-4 py-3 text-center ${ok ? 'border-pass/40 bg-pass-50' : 'border-fail/40 bg-fail-50'}`}>
        <p className="text-sm font-bold text-ink">Evidence Package Integrity</p>
        <p className={`text-lg font-extrabold ${ok ? 'text-pass' : 'text-fail'}`}>{ok ? 'VERIFIED' : 'FAILED'}</p>
        <p className="text-xs text-muted">{ok ? 'Every document was read back and matches its SHA-256 in the evidence manifest.' : 'A document on disk does not match the evidence manifest.'}</p>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Button onClick={onExport}>⭱ Export Evidence Package</Button>
        {exported && <span className="min-w-0 truncate text-xs text-pass select-text" title={exported}>Copied to {exported}</span>}
      </div>
      <p className="mt-3 text-xs text-muted">The documents are JSON files. Printable PDF copies for the IQ binder come in a later build.</p>
    </div>
  );
}

// 12 --------------------------------------------------------------------------
export function Complete({ ctx, verification, activationKey, keyError, onKey, startNxGen, onStart, onReport, reportNote }: { ctx: InstallerContext; verification: InstallationVerificationReport | null; activationKey: string; keyError: string | null; onKey: (v: string) => void; startNxGen: boolean; onStart: (v: boolean) => void; onReport: () => void; reportNote?: string | null }) {
  const failed = verification?.result === 'FAIL';
  return (
    <div>
      <h2 className="mb-4 text-center text-xl font-extrabold text-ink">NxGen Platform Installation Completed</h2>
      <div className="flex items-center gap-4">
        <StatusIcon tone={failed ? 'warn' : 'pass'} className="h-14 w-14 shrink-0" />
        <div>
          <p className={`text-lg font-extrabold ${failed ? 'text-warn' : 'text-pass'}`}>{failed ? 'INSTALLED — NOT VERIFIED' : 'INSTALLATION VERIFIED'}</p>
          <p className="text-sm text-muted">{failed ? 'NxGen is installed, but a verification check failed. See the evidence.' : 'Your NxGen Platform has been successfully installed and verified.'}</p>
        </div>
      </div>
      <dl className="mt-4 divide-y divide-line rounded-md border border-line bg-white text-sm">
        {[
          ['Installation ID', ctx.installationId],
          ['Platform Instance', verification?.platformInstanceId ?? '—'],
          ['NxGen Version', `${ctx.version}${ctx.buildNumber !== 'dev' ? ` (build ${ctx.buildNumber})` : ''}`],
          ['Installation Date', new Date(verification?.verifiedAt ?? Date.now()).toLocaleString()],
        ].map(([k, v]) => (
          <div key={k} className="flex justify-between gap-4 px-4 py-2">
            <dt className="text-muted">{k}</dt>
            <dd className="font-mono font-bold text-brand select-text">{v}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-4 rounded-md border border-line bg-white p-4">
        <label className="text-sm font-bold text-ink" htmlFor="nx-key">Activation key <span className="font-normal text-muted">(optional)</span></label>
        <p className="text-xs text-muted">The key you received from Crescent Scientific. NxGen uses it when it is activated; you can also enter it in NxGen later.</p>
        <input id="nx-key" value={activationKey} onChange={(e) => onKey(e.target.value)} placeholder="NXG-XXXX-XXXX-XXXX" spellCheck={false} className="mt-2 w-full rounded-md border border-line bg-white px-3 py-1.5 font-mono text-sm uppercase" />
        {keyError && <p className="mt-1 text-xs text-fail" role="alert">{keyError}</p>}
      </div>
      <div className="mt-4">
        <Callout tone="warn" title="Next Step">Open NxGen, activate it (Save Activation Request → licence file from Crescent Scientific), create the first administrator, and complete IQ/OQ qualification before using NxGen in a production environment.</Callout>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-4">
        <Button onClick={onReport}>Save Installation Report</Button>
        <label className="flex cursor-pointer items-center gap-2 text-sm font-bold">
          <input type="checkbox" className="accent-brand" checked={startNxGen} onChange={(e) => onStart(e.target.checked)} /> Open NxGen when I click Finish
        </label>
      </div>
      {reportNote && <p className="mt-2 break-all text-xs text-muted select-text" role="status">{reportNote}</p>}
    </div>
  );
}
