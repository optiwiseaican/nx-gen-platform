import { StrictMode, useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { InstallationPlan, InstallerChoices, InstallerContext, PackageVerification, ScanProgress, ScanResult } from './api';
import { api } from './api';
import { Deployment, Locked, LocationsScreen, Plan, Prerequisites, Readiness, Scan, STEPS, useLocationReport, Verification, Welcome } from './screens';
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
        if (wanted > 1) await jumpTo(wanted, { ...choicesRef.current, installationType: type, locations: c.defaults });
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
  }, [step, ctx, scan, plan, verification, choices]);

  if (error) return <Shell step={step} ctx={ctx} onClose={() => void api.quit()} footer={null}><div className="p-6 text-fail">{error}</div></Shell>;
  if (!ctx) return <Shell step={1} ctx={null} onClose={() => void api.quit()} footer={null}><p className="flex items-center gap-2 p-6 text-sm text-muted"><StatusIcon tone="progress" /> Starting the NxGen Smart Installer…</p></Shell>;

  const canNext =
    step === 1
      ? true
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
                    : false;
  const nextLabel = step === 7 ? 'Install Prerequisites' : step === 8 ? 'Install NxGen' : 'Next';
  const back = () => setStep((s) => Math.max(1, s - 1));
  const next = () => {
    if (!canNext) return;
    if (step === 7) setStep(8);
    else setStep((s) => Math.min(LAST_STEP, s + 1));
  };
  const rescan = () => {
    setScan(null);
    setProgress(null);
    setPlan(null);
    setAcknowledged(false);
    setStep(5);
  };

  const footer = (
    <>
      {step > 1 && step !== 5 && (
        <Button onClick={back}>‹ Back</Button>
      )}
      {step === 5 && scan && <Button onClick={rescan}>Scan again</Button>}
      {step === 6 && (
        <>
          <Button onClick={rescan}>Scan again</Button>
          <Button onClick={() => void api.exportReadiness(scan!, choices).then(setExported)}>Export</Button>
        </>
      )}
      <Button variant="primary" disabled={!canNext} onClick={next} title={step === 8 && ctx.availableSteps <= 8 ? 'Installing arrives in the next build of the Smart Installer' : undefined}>
        {nextLabel} ›
      </Button>
    </>
  );

  return (
    <Shell step={step} ctx={ctx} onClose={() => void api.quit()} footer={footer} note={exported ? `System Readiness Report saved: ${exported}` : null}>
      {step === 1 && <Welcome ctx={ctx} choices={choices} onChoices={(c) => void updateChoices(c)} />}
      {step === 2 && <Verification v={verification} />}
      {step === 3 && <Deployment choices={choices} onChoices={(c) => void updateChoices(c)} />}
      {step === 4 && <LocationsScreen ctx={ctx} choices={choices} report={locationReport} onChoices={(c) => void updateChoices(c)} />}
      {step === 5 && <Scan progress={progress} result={scan} />}
      {step === 6 && scan && <Readiness scan={scan} acknowledged={acknowledged} onAcknowledge={setAcknowledged} />}
      {step === 7 && scan && <Prerequisites scan={scan} />}
      {step === 8 && <Plan plan={plan} ctx={ctx} />}
      {step > 8 && <Locked step={step} />}
    </Shell>
  );
}

function Shell({ step, ctx, footer, note, onClose, children }: { step: number; ctx: InstallerContext | null; footer: React.ReactNode; note?: string | null; onClose: () => void; children: React.ReactNode }) {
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
          <button type="button" onClick={onClose} aria-label="Close the installer" className="no-drag grid h-7 w-7 place-items-center rounded text-white/80 hover:bg-white/10 hover:text-white">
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
