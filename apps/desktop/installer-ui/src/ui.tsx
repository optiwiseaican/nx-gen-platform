import type { ReactNode } from 'react';
import type { CheckResult } from './api';

export type Tone = 'pass' | 'warn' | 'fail' | 'info' | 'muted';

export const toneOf = (status: CheckResult['status']): Tone => (status === 'PASS' ? 'pass' : status === 'WARNING' ? 'warn' : status === 'FAIL' ? 'fail' : 'info');

const BADGE: Record<Tone, string> = {
  pass: 'bg-pass-50 text-pass border-pass/30',
  warn: 'bg-warn-50 text-warn border-warn/30',
  fail: 'bg-fail-50 text-fail border-fail/30',
  info: 'bg-brand-50 text-brand border-brand/30',
  muted: 'bg-canvas text-muted border-line',
};

export function Badge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <span className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-bold uppercase tracking-wide whitespace-nowrap ${BADGE[tone]}`}>{children}</span>;
}

/** The status word the mock-up shows: PASS, WILL INSTALL, WARNING, FAIL, INFO. */
export function StatusBadge({ r }: { r: Pick<CheckResult, 'status' | 'action'> }) {
  if (r.action === 'WILL_INSTALL') return <Badge tone="info">Will install</Badge>;
  if (r.status === 'PASS') return <Badge tone="pass">Pass</Badge>;
  if (r.status === 'WARNING') return <Badge tone="warn">Warning</Badge>;
  if (r.status === 'FAIL') return <Badge tone="fail">Fail</Badge>;
  return <Badge tone="muted">Info</Badge>;
}

export function StatusIcon({ tone, className = 'h-5 w-5' }: { tone: Tone | 'pending' | 'progress'; className?: string }) {
  const color = tone === 'pass' ? 'text-pass' : tone === 'warn' ? 'text-warn' : tone === 'fail' ? 'text-fail' : tone === 'info' ? 'text-brand' : 'text-muted';
  if (tone === 'progress')
    return (
      <svg viewBox="0 0 20 20" className={`${className} spin text-brand`} aria-hidden>
        <circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2.5" />
        <path d="M10 3a7 7 0 0 1 7 7" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
      </svg>
    );
  if (tone === 'pending')
    return (
      <svg viewBox="0 0 20 20" className={`${className} text-line`} aria-hidden>
        <circle cx="10" cy="10" r="7.5" fill="none" stroke="currentColor" strokeWidth="2" />
      </svg>
    );
  return (
    <svg viewBox="0 0 20 20" className={`${className} ${color}`} aria-hidden>
      <circle cx="10" cy="10" r="9" fill="currentColor" />
      {tone === 'pass' && <path d="M6 10.5l2.5 2.5L14 7.5" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />}
      {tone === 'fail' && <path d="M7 7l6 6M13 7l-6 6" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" />}
      {(tone === 'warn' || tone === 'info' || tone === 'muted') && <path d="M10 5.5v5.5M10 14h.01" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" />}
    </svg>
  );
}

export function Callout({ tone, title, children }: { tone: Tone; title?: ReactNode; children?: ReactNode }) {
  const bg = tone === 'pass' ? 'bg-pass-50 border-pass/30' : tone === 'warn' ? 'bg-warn-50 border-warn/30' : tone === 'fail' ? 'bg-fail-50 border-fail/30' : 'bg-brand-50 border-brand/30';
  return (
    <div className={`flex items-start gap-3 rounded-md border px-4 py-3 ${bg}`} role={tone === 'fail' ? 'alert' : undefined}>
      <StatusIcon tone={tone} className="mt-0.5 h-6 w-6 shrink-0" />
      <div className="min-w-0 text-sm">
        {title && <p className="font-bold text-ink">{title}</p>}
        {children && <div className="text-muted">{children}</div>}
      </div>
    </div>
  );
}

export function Button({ variant = 'secondary', className = '', ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'ghost' }) {
  const base = 'inline-flex min-h-9 items-center justify-center gap-1.5 rounded-md px-4 text-sm font-bold transition-colors disabled:cursor-not-allowed disabled:opacity-50';
  const look = variant === 'primary' ? 'bg-brand text-white shadow-brand hover:bg-brand-700' : variant === 'ghost' ? 'text-brand hover:bg-brand-50' : 'border border-line bg-white text-ink hover:bg-canvas';
  return <button type="button" className={`${base} ${look} ${className}`} {...props} />;
}

export function Card({ title, children, className = '' }: { title?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`rounded-md border border-line bg-white ${className}`}>
      {title && <h3 className="border-b border-line px-4 py-2 text-[11px] font-bold tracking-wide text-brand uppercase">{title}</h3>}
      {children}
    </section>
  );
}

export function Row({ label, value, detail, right }: { label: ReactNode; value?: ReactNode; detail?: ReactNode; right?: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 border-b border-line px-4 py-2.5 last:border-b-0">
      <div className="min-w-0">
        <p className="text-sm font-bold text-ink">{label}</p>
        {value && <p className="text-sm text-muted">{value}</p>}
        {detail && <p className="mt-0.5 text-xs text-muted">{detail}</p>}
      </div>
      {right && <div className="shrink-0 pt-0.5">{right}</div>}
    </div>
  );
}

export function Progress({ value, tone = 'brand' }: { value: number; tone?: 'brand' | 'pass' }) {
  return (
    <div className="h-2.5 w-full overflow-hidden rounded-full bg-line" role="progressbar" aria-valuenow={Math.round(value)} aria-valuemin={0} aria-valuemax={100}>
      <div className={`h-full rounded-full transition-[width] duration-300 ${tone === 'pass' ? 'bg-pass' : 'bg-brand'}`} style={{ width: `${Math.min(100, Math.max(0, value))}%` }} />
    </div>
  );
}

export function Radio({ checked, disabled, title, children, onSelect, badge }: { checked: boolean; disabled?: boolean; title: ReactNode; children?: ReactNode; onSelect: () => void; badge?: ReactNode }) {
  return (
    <label className={`flex gap-3 rounded-md border p-3 ${disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'} ${checked ? 'border-brand bg-brand-50' : 'border-line bg-white hover:bg-canvas'}`}>
      <input type="radio" className="mt-1 accent-brand" checked={checked} disabled={disabled} onChange={onSelect} />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2 text-sm font-bold text-ink">
          {title}
          {badge}
        </span>
        {children && <span className="mt-0.5 block text-xs text-muted">{children}</span>}
      </span>
    </label>
  );
}

export const fmtGB = (bytes: number | null) => (bytes === null ? '—' : bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(bytes >= 10 * 1024 ** 3 ? 0 : 1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`);
