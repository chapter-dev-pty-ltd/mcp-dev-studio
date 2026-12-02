// Small UI primitives. Dense, quiet, keyboard-friendly.
import { useEffect, useRef, type ButtonHTMLAttributes, type ReactNode } from 'react'

export const cx = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(' ')

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'ghost' | 'subtle' | 'danger'; size?: 'sm' | 'md'; kbd?: string; icon?: ReactNode }
export function Button({ variant = 'subtle', size = 'md', kbd, icon, className, children, ...rest }: BtnProps) {
  return (
    <button
      {...rest}
      className={cx(
        'inline-flex items-center gap-1.5 rounded-md font-medium whitespace-nowrap transition-colors disabled:opacity-45 disabled:pointer-events-none select-none',
        size === 'sm' ? 'h-6 px-2 text-xs' : 'h-7 px-2.5 text-sm',
        variant === 'primary' && 'bg-accent text-accent-fg hover:brightness-110 shadow-sm',
        variant === 'subtle' && 'bg-raised text-fg border border-line hover:bg-hover hover:border-line-strong',
        variant === 'ghost' && 'text-muted hover:text-fg hover:bg-hover',
        variant === 'danger' && 'text-bad hover:bg-bad-soft',
        className,
      )}
    >
      {icon}
      {children}
      {kbd && <Kbd className={cx('ml-0.5 -mr-1 opacity-70', variant === 'primary' && 'border-white/40 text-white')}>{kbd}</Kbd>}
    </button>
  )
}

export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return <kbd className={cx('inline-flex h-4 min-w-4 items-center justify-center rounded border border-line-strong px-1 font-sans text-2xs text-muted', className)}>{children}</kbd>
}

const TONES = {
  neutral: 'bg-raised text-muted border-line',
  accent: 'bg-accent-soft text-accent border-transparent',
  good: 'bg-good-soft text-good border-transparent',
  warn: 'bg-warn-soft text-warn border-transparent',
  bad: 'bg-bad-soft text-bad border-transparent',
  info: 'bg-info-soft text-info border-transparent',
}
export type Tone = keyof typeof TONES
export function Badge({ tone = 'neutral', children, className, title }: { tone?: Tone; children: ReactNode; className?: string; title?: string }) {
  return (
    <span title={title} className={cx('inline-flex h-[18px] items-center gap-1 rounded border px-1.5 text-2xs font-medium whitespace-nowrap tabular', TONES[tone], className)}>
      {children}
    </span>
  )
}

export function Dot({ tone, pulse }: { tone: Tone; pulse?: boolean }) {
  const c = { neutral: 'bg-faint', accent: 'bg-accent', good: 'bg-good', warn: 'bg-warn', bad: 'bg-bad', info: 'bg-info' }[tone]
  return <span className={cx('inline-block size-1.5 rounded-full', c, pulse && 'pulse')} />
}

export function Panel({ title, actions, children, className, bodyClass, sub }: { title?: ReactNode; sub?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string; bodyClass?: string }) {
  return (
    <section className={cx('rounded-lg border border-line bg-panel min-w-0', className)}>
      {(title || actions) && (
        <header className="flex h-9 items-center gap-2 border-b border-line px-3">
          <h3 className="text-xs font-semibold text-fg">{title}</h3>
          {sub && <span className="text-xs text-faint truncate">{sub}</span>}
          <div className="ml-auto flex items-center gap-1">{actions}</div>
        </header>
      )}
      <div className={bodyClass}>{children}</div>
    </section>
  )
}

export function Stat({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: ReactNode; tone?: Tone }) {
  const color = tone ? { neutral: 'text-fg', accent: 'text-accent', good: 'text-good', warn: 'text-warn', bad: 'text-bad', info: 'text-info' }[tone] : 'text-fg'
  return (
    <div className="min-w-0">
      <div className="text-2xs font-medium uppercase tracking-wider text-faint">{label}</div>
      <div className={cx('mt-0.5 text-lg font-semibold tabular leading-tight', color)}>{value}</div>
      {sub && <div className="text-xs text-muted truncate">{sub}</div>}
    </div>
  )
}

export function Empty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 px-6 py-14 text-center">
      <div className="text-sm font-medium text-fg">{title}</div>
      {children && <div className="max-w-md text-xs text-muted leading-relaxed">{children}</div>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  )
}

export function Spinner({ className }: { className?: string }) {
  return <span className={cx('inline-block size-3 animate-spin rounded-full border-[1.5px] border-current border-t-transparent opacity-70', className)} />
}

export function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label?: ReactNode }) {
  return (
    <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted select-none">
      <button type="button" role="switch" aria-checked={on} onClick={() => onChange(!on)} className={cx('relative h-3.5 w-6 rounded-full transition-colors', on ? 'bg-accent' : 'bg-line-strong')}>
        <span className={cx('absolute top-0.5 size-2.5 rounded-full bg-white shadow transition-all', on ? 'left-3' : 'left-0.5')} />
      </button>
      {label}
    </label>
  )
}

export function Tabs<T extends string>({ value, onChange, items }: { value: T; onChange: (v: T) => void; items: { id: T; label: ReactNode; count?: number }[] }) {
  return (
    <div className="flex items-center gap-0.5 rounded-md bg-raised p-0.5 border border-line">
      {items.map((i) => (
        <button key={i.id} onClick={() => onChange(i.id)} className={cx('h-6 rounded px-2 text-xs font-medium transition-colors', value === i.id ? 'bg-panel text-fg shadow-sm' : 'text-muted hover:text-fg')}>
          {i.label}
          {i.count !== undefined && <span className="ml-1 text-faint tabular">{i.count}</span>}
        </button>
      ))}
    </div>
  )
}

export function Modal({ open, onClose, title, children, width = 'max-w-lg' }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; width?: string }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])
  if (!open) return null
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 pt-[12vh] backdrop-blur-[2px]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={ref} className={cx('enter w-full rounded-xl border border-line-strong bg-panel', width)} style={{ boxShadow: 'var(--shadow)' }}>
        <div className="flex h-10 items-center border-b border-line px-4 text-sm font-semibold">
          {title}
          <button onClick={onClose} className="ml-auto text-muted hover:text-fg text-lg leading-none">×</button>
        </div>
        {children}
      </div>
    </div>
  )
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="block">
      <div className="mb-1 text-xs font-medium text-muted">{label}</div>
      {children}
      {hint && <div className="mt-1 text-2xs text-faint">{hint}</div>}
    </label>
  )
}

export const inputCls = 'w-full rounded-md border border-line bg-bg px-2 py-1.5 text-sm text-fg placeholder:text-faint focus:border-accent focus:outline-none'

export function Code({ children, className }: { children: ReactNode; className?: string }) {
  return <pre className={cx('mono overflow-auto whitespace-pre-wrap break-words rounded-md bg-bg border border-line p-2 text-muted leading-relaxed', className)}>{children}</pre>
}

/** Collapsible JSON / text block with size readout. */
export function Payload({ text, max = 220 }: { text: string; max?: number }) {
  let pretty = text
  try {
    if (/^\s*[[{]/.test(text)) pretty = JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    /* not JSON */
  }
  return (
    <details className="group">
      <summary className="mono cursor-pointer list-none truncate text-muted hover:text-fg">
        <span className="mr-1 inline-block text-faint transition-transform group-open:rotate-90">›</span>
        {pretty.replace(/\s+/g, ' ').slice(0, max)}
      </summary>
      <Code className="mt-1 max-h-80">{pretty}</Code>
    </details>
  )
}

export function SeverityIcon({ s }: { s: 'error' | 'warn' | 'info' | 'high' | 'medium' | 'low' }) {
  const tone = s === 'error' || s === 'high' ? 'text-bad' : s === 'warn' || s === 'medium' ? 'text-warn' : 'text-info'
  return (
    <svg viewBox="0 0 16 16" className={cx('size-3.5 shrink-0', tone)} fill="currentColor">
      {s === 'error' || s === 'high' ? <path d="M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM7.25 4.5h1.5v4.75h-1.5V4.5Zm0 6h1.5V12h-1.5v-1.5Z" /> : s === 'warn' || s === 'medium' ? <path d="M8.9 2.2a1 1 0 0 0-1.8 0L1.4 12.6A1 1 0 0 0 2.3 14h11.4a1 1 0 0 0 .9-1.4L8.9 2.2ZM7.25 6h1.5v3.75h-1.5V6Zm0 4.75h1.5v1.5h-1.5v-1.5Z" /> : <path d="M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Zm-.75 3h1.5V6h-1.5V4.5Zm0 2.75h1.5V11.5h-1.5V7.25Z" />}
    </svg>
  )
}

const stroke = { viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, className: 'size-3.5 shrink-0' }
export const CopyIcon = () => (
  <svg {...stroke}>
    <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
    <path d="M10.5 5.5V3.5A1 1 0 0 0 9.5 2.5H3.5a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" />
  </svg>
)
export const GitHubIcon = () => (
  <svg viewBox="0 0 16 16" fill="currentColor" className="size-3.5 shrink-0" aria-hidden>
    <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z" />
  </svg>
)
