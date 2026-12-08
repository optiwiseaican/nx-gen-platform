import { StrictMode, useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { EvidencePackage, InstallationPlan, InstallationVerificationReport, InstallerChoices, InstallerContext, InstallProgress, PackageVerification, ScanProgress, ScanResult } from './api';
import { api } from './api';
import { Complete, Deployment, Evidence, Installing, InstallVerification, Locked, LocationsScreen, Plan, Prerequisites, Readiness, Scan, STEPS, useLocationReport, Verification, Welcome } from './screens';
import { Button, StatusIcon } from './ui';
import './styles.css';

const LAST_STEP = STEPS.length;

function App() {
  const [ctx, setCtx] = useState<InstallerContext | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [step, setStep] = useState(1);
  const [choices, setChoices] = useState<InstallerChoices>({ installationType: 'NEW', deploymentType: 'STANDALONE', locations: { application: '', data: '', backup: '' }, installCamera: true });
  const [verification, setVerification] = useState<PackageVerification | null>(null);
  const [progress, setProgress] = useState<ScanProgress | null>(null);
  const [scan, setScan] = useState<ScanResult | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [plan, setPlan] = useState<InstallationPlan | null>(null);
  const [exported, setExported] = useState<string | null>(null);
  const scanning = useRef(false);
  // Screens 9–12
  const [install, setInstall] = useState<InstallProgress | null>(null);
  const [installStarted, setInstallStarted] = useState(false);
  const [reportNote, setReportNote] = useState<string | null>(null);
  const [installCheck, setInstallCheck] = useState<InstallationVerificationReport | null>(null);
  const [evidence, setEvidence] = useState<EvidencePackage | null>(null);
  const [evidenceExport, setEvidenceExport] = useState<string | null>(null);
  const [activationKey, setActivationKey] = useState('');
  const [keyError, setKeyError] = useState<string | null>(null);
  const [startNxGen, setStartNxGen] = useState(true);
  const [finishing, setFinishing] = useState(false);
  const working = useRef({ install: false, verify: false, evidence: false });
  const locationReport = useLocationReport(choices, step === 4 && !!ctx);

  // Boot: context, then the right installation type and folders for this computer.
  useEffect(() => {
    api
      .getContext()
      .then(async (c) => {
        const installed = !!c.existing && !c.existing.dataOnly;
        const type: InstallerChoices['installationType'] = installed ? 'UPGRADE' : 'NEW';
        setChoices((ch) => ({ ...ch, installationType: type, locations: c.defaults }));
        if (installed) setChoices((ch) => ({ ...ch, locations: { application: c.existing!.installDir ?? c.defaults.application, data: c.existing!.dataDir ?? c.defaults.data, backup: c.defaults.backup } }));
        setCtx(c);
        // ?screen=N jumps ahead: browser development with the mock, and the Electron smoke test.
        const wanted = Number(new URLSearchParams(location.search).get('screen'));
        if (wanted > 1) await jumpTo(wanted, { ...choicesRef.current, installationType: type, locations: installed ? { application: c.existing!.installDir ?? c.defaults.application, data: c.existing!.dataDir ?? c.defaults.data, backup: c.defaults.backup } : c.defaults });
      })
      .catch((e: Error) => setError(e.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const choicesRef = useRef(choices);
  choicesRef.current = choices;

  async function jumpTo(target: number, ch: InstallerChoices) {
    if (target >= 2) setVerification(await api.verifyPackage());
    if (target >= 5) {
      const s = await api.scan(ch);
      setScan(s);
      setAcknowledged(true);
      if (target >= 8) setPlan(await api.plan(ch, s));
      if (target >= 9) setInstall(await api.install(ch, s));
      if (target >= 10) setInstallCheck(await api.verifyInstallation());
      if (target >= 11) setEvidence(await api.generateEvidence());
    }
    setStep(Math.min(target, LAST_STEP));
  }

  // Anything that changes what the scan would say invalidates its result.
  const updateChoices = useCallback(async (next: InstallerChoices) => {
    if (next.installationType !== choicesRef.current.installationType) next = { ...next, locations: await api.lockedLocations(next.installationType) };
    setChoices(next);
    setScan(null);
    setProgress(null);
    setPlan(null);
    setAcknowledged(false);
  }, []);

  // Screen work that starts on arrival.
  useEffect(() => {
    if (!ctx) return;
    if (step === 2 && !verification) void api.verifyPackage().then(setVerification).catch((e: Error) => setError(e.message));
    if (step === 5 && !scan && !scanning.current) {
      scanning.current = true;
      setProgress(null);
      const off = api.onScanProgress(setProgress);
      api
        .scan(choices)
        .then(setScan)
        .catch((e: Error) => setError(e.message))
        .finally(() => {
          off();
          scanning.current = false;
        });
    }
    if (step === 8 && scan && !plan) void api.plan(choices, scan).then(setPlan).catch((e: Error) => setError(e.message));
    if (step === 10 && !installCheck && !working.current.verify) {
      working.current.verify = true;
      void api
        .verifyInstallation()
        .then(setInstallCheck)
        .catch((e: Error) => setError(e.message))
        .finally(() => (working.current.verify = false));
    }
    if (step === 11 && !evidence && !working.current.evidence) {
      working.current.evidence = true;
      void api
        .generateEvidence()
        .then(setEvidence)
        .catch((e: Error) => setError(e.message))
        .finally(() => (working.current.evidence = false));
    }
  }, [step, ctx, scan, plan, verification, choices, installCheck, evidence]);

  // "Install NxGen" on the plan screen: from here on there is no way back, only forward or Close.
  const startInstall = () => {
    if (!scan || working.current.install) return;
    working.current.install = true;
    setInstall(null);
    setInstallStarted(true);
    setStep(9);
    const off = api.onInstallProgress(setInstall);
    api
      .install(choices, scan)
      .then(setInstall)
      .catch((e: Error) => setInstall({ state: 'FAILED', steps: [], startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), warnings: 0, errors: 1, error: e.message, logFile: null }))
      .finally(() => {
        off();
        working.current.install = false;
      });
  };
  const finish = async () => {
    setFinishing(true);
    const problem = await api.saveActivationKey(activationKey);
    setKeyError(problem);
    if (problem) return setFinishing(false);
    await api.finish(startNxGen);
  };
  const installRunning = step === 9 && (!install || install.state === 'RUNNING');

  if (error) return <Shell step={step} ctx={ctx} onClose={() => void api.quit()} footer={null}><div className="p-6 text-fail">{error}</div></Shell>;
  if (!ctx) return <Shell step={1} ctx={null} onClose={() => void api.quit()} footer={null}><p className="flex items-center gap-2 p-6 text-sm text-muted"><StatusIcon tone="progress" /> Starting the NxGen Smart Installer…</p></Shell>;

  const alreadyInstalled = !!ctx.existing && !ctx.existing.dataOnly;
  const typeOk = alreadyInstalled ? choices.installationType === 'UPGRADE' : choices.installationType === 'NEW';
  const canNext =
    step === 1
      ? typeOk
      : step === 2
        ? !!verification && (verification.ok || verification.development)
        : step === 3
          ? choices.deploymentType === 'STANDALONE'
          : step === 4
            ? !!locationReport?.ok
            : step === 5
              ? !!scan
              : step === 6
                ? !!scan && scan.readiness !== 'BLOCKED' && (scan.readiness === 'READY' || acknowledged)
                : step === 7
                  ? true
                  : step === 8
                    ? ctx.availableSteps > 8 && !!plan
                    : step === 9
                      ? install?.state === 'DONE'
                      : step === 10
                        ? !!installCheck
                        : step === 11
                          ? !!evidence
                          : false;
  const nextLabel = step === 7 ? 'Install Prerequisites' : step === 8 ? 'Install NxGen' : 'Next';
  const back = () => setStep((s) => Math.max(1, s - 1));
  const next = () => {
    if (!canNext) return;
    if (step === 8) startInstall();
    else if (step === 7) setStep(8);
    else setStep((s) => Math.min(LAST_STEP, s + 1));
  };
  const rescan = () => {
    setScan(null);
    setProgress(null);
    setPlan(null);
    setAcknowledged(false);
    setStep(5);
  };

  const footer =
    step >= 9 ? (
      <>
        {step === 9 && install?.state === 'FAILED' && (
          <>
            <Button onClick={() => setStep(8)}>‹ Back to the plan</Button>
            <Button variant="primary" onClick={() => void api.quit()}>Close</Button>
          </>
        )}
        {step === 10 && installCheck && <Button onClick={() => setInstallCheck(null)}>Verify again</Button>}
        {step === 12 ? (
          <Button variant="primary" disabled={finishing} onClick={() => void finish()}>Finish</Button>
        ) : (
          !(step === 9 && install?.state === 'FAILED') && (
            <Button variant="primary" disabled={!canNext} onClick={next}>Next ›</Button>
          )
        )}
      </>
    ) : (
      <>
        {step > 1 && step !== 5 && <Button onClick={back}>‹ Back</Button>}
        {step === 5 && scan && <Button onClick={rescan}>Scan again</Button>}
        {step === 6 && (
          <>
            <Button onClick={rescan}>Scan again</Button>
            <Button onClick={() => void api.exportReadiness(scan!, choices).then(setExported)}>Export</Button>
          </>
        )}
        <Button variant="primary" disabled={!canNext} onClick={next} title={step === 8 && ctx.availableSteps <= 8 ? 'Installing needs the NxGen setup on Windows' : undefined}>
          {nextLabel} ›
        </Button>
      </>
    );

  return (
    <Shell step={step} ctx={ctx} onClose={installRunning ? null : () => void api.quit()} footer={footer} note={exported && step < 9 ? `System Readiness Report saved: ${exported}` : null}>
      {step === 1 && <Welcome ctx={ctx} choices={choices} onChoices={(c) => void updateChoices(c)} />}
      {step === 2 && <Verification v={verification} />}
      {step === 3 && <Deployment choices={choices} onChoices={(c) => void updateChoices(c)} />}
      {step === 4 && <LocationsScreen ctx={ctx} choices={choices} report={locationReport} onChoices={(c) => void updateChoices(c)} />}
      {step === 5 && <Scan progress={progress} result={scan} />}
      {step === 6 && scan && <Readiness scan={scan} acknowledged={acknowledged} onAcknowledge={setAcknowledged} />}
      {step === 7 && scan && <Prerequisites scan={scan} />}
      {step === 8 && <Plan plan={plan} ctx={ctx} />}
      {step > 8 && ctx.availableSteps <= 8 && <Locked step={step} />}
      {step === 9 && ctx.availableSteps > 8 && <Installing progress={install} started={installStarted} upgrade={choices.installationType === 'UPGRADE'} />}
      {step === 10 && ctx.availableSteps > 8 && <InstallVerification report={installCheck} />}
      {step === 11 && ctx.availableSteps > 8 && <Evidence evidence={evidence} exported={evidenceExport} onExport={() => void api.exportEvidence().then((p) => p && setEvidenceExport(p)).catch((e: Error) => setEvidenceExport(`failed: ${e.message}`))} />}
      {step === 12 && ctx.availableSteps > 8 && <Complete ctx={ctx} verification={installCheck} activationKey={activationKey} keyError={keyError} onKey={setActivationKey} startNxGen={startNxGen} onStart={setStartNxGen} reportNote={reportNote} onReport={() => void api.openInstallationReport().then((file) => file && setReportNote(`Report saved and opened: ${file}`), (err: Error) => setReportNote(`The report could not be saved: ${err.message}`))} />}
    </Shell>
  );
}

function Shell({ step, ctx, footer, note, onClose, children }: { step: number; ctx: InstallerContext | null; footer: React.ReactNode; note?: string | null; onClose: (() => void) | null; children: React.ReactNode }) {
  const available = ctx?.availableSteps ?? LAST_STEP;
  return (
    <div className="flex h-full flex-col">
      <header className="drag flex items-center justify-between bg-navy px-4 py-2.5 text-white">
        <p className="text-base">
          <span className="font-extrabold">Nx</span>
          <span className="font-extrabold text-brand-100">Gen</span>
          <span className="ml-2 text-sm text-white/80">Smart Installer</span>
        </p>
        <div className="flex items-center gap-3">
          <p className="text-sm font-semibold">
            {step}. {STEPS[step - 1]}
          </p>
          <button type="button" onClick={onClose ?? undefined} disabled={!onClose} title={onClose ? undefined : 'NxGen is being installed'} aria-label="Close the installer" className="no-drag disabled:opacity-30 grid h-7 w-7 place-items-center rounded text-white/80 hover:bg-white/10 hover:text-white">
            ✕
          </button>
        </div>
      </header>
      <div className="flex min-h-0 flex-1">
        <nav aria-label="Installation steps" className="w-48 shrink-0 overflow-y-auto border-r border-line bg-white px-3 py-4">
          <ol className="grid gap-0.5">
            {STEPS.map((label, i) => {
              const n = i + 1;
              const state = n < step ? 'done' : n === step ? 'current' : n > available ? 'locked' : 'todo';
              return (
                <li key={label} className={`flex items-center gap-2 rounded px-2 py-1.5 text-[13px] ${state === 'current' ? 'bg-brand-50 font-bold text-brand' : state === 'done' ? 'text-ink' : 'text-muted'}`} aria-current={state === 'current' ? 'step' : undefined}>
                  <span className={`grid h-5 w-5 shrink-0 place-items-center rounded-full border text-[10px] font-bold ${state === 'done' ? 'border-pass bg-pass text-white' : state === 'current' ? 'border-brand bg-brand text-white' : 'border-line bg-white text-muted'}`}>{state === 'done' ? '✓' : n}</span>
                  <span className="truncate">{label}</span>
                </li>
              );
            })}
          </ol>
        </nav>
        <main className="min-w-0 flex-1 overflow-y-auto p-6">{children}</main>
      </div>
      <footer className="flex items-center justify-between gap-3 border-t border-line bg-white px-4 py-2.5">
        <p className="min-w-0 truncate text-xs text-muted">
          Installation ID: <span className="font-mono font-semibold text-ink">{ctx?.installationId ?? '—'}</span>
          {note && <span className="ml-3 text-pass">{note}</span>}
        </p>
        <div className="flex shrink-0 items-center gap-2">{footer}</div>
      </footer>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
