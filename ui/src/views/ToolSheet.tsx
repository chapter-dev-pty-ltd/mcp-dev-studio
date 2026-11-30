// One tool, opened from anywhere: what the agent sees, what's wrong, try it.
import { useEffect, useMemo, useRef, useState } from 'react'
import { useApp } from '../lib/state'
import { api, fmt, type Analytics, type Candidate, type FieldPlan, type Overrides, type Prefill, type ToolInfo } from '../lib/api'
import { Button, Spinner, cx, inputCls } from '../components/ui'
import { UiFrame } from './UiFrame'

type Result = { text: string; isError: boolean; durationMs: number; resultTokens: number; ui?: { uri: string; html: string } }

export function ToolSheet() {
  const { openTool, showTool, state, analysis, refresh, toast } = useApp()
  const tool = state?.surface?.tools.find((t) => t.name === openTool)
  const [overrides, setOverrides] = useState<Overrides>({})
  const [draft, setDraft] = useState('')
  const [usage, setUsage] = useState<Analytics['tools'][number]>()

  useEffect(() => {
    if (!tool) return
    void api.get<Overrides>('/api/overrides').then((o) => {
      setOverrides(o)
      setDraft(o[tool.name]?.description ?? tool.description ?? '')
    })
    void api.get<Analytics>('/api/analytics?days=14').then((a) => setUsage(a.tools.find((t) => t.tool === tool.name)))
  }, [tool])

  const issues = useMemo(() => analysis?.lint.filter((l) => l.tools.includes(openTool ?? '')) ?? [], [analysis, openTool])
  const gaps = useMemo(() => analysis?.map.gaps.filter((g) => g.tools.includes(openTool ?? '')) ?? [], [analysis, openTool])
  if (!tool) return null
  const cost = analysis?.costs.find((c) => c.name === tool.name)
  const ov = overrides[tool.name]
  const original = tool.description ?? ''
  const current = ov?.description ?? original
  const dirty = draft !== current

  const save = async (next: Overrides[string] | null) => {
    const all = { ...overrides }
    if (!next || (!next.hidden && (next.description === undefined || next.description === original))) delete all[tool.name]
    else all[tool.name] = next
    setOverrides(await api.put<Overrides>('/api/overrides', all))
    if (!next) setDraft(original)
    await refresh()
    toast(next ? 'Saved — the agent now sees this version' : 'Restored the server’s version')
  }

  return (
    <>
      <div className="fixed inset-0 z-30 bg-black/20" onClick={() => showTool(undefined)} />
      <aside className="enter fixed inset-y-0 right-0 z-40 flex w-[560px] max-w-full flex-col border-l border-line-strong bg-bg" style={{ boxShadow: 'var(--shadow)' }}>
        <div className="flex items-center gap-3 px-7 pt-6">
          <h2 className="mono text-lg font-semibold">{tool.name}</h2>
          {tool.annotations?.readOnlyHint && <span className="text-xs text-faint">read-only</span>}
          <button onClick={() => showTool(undefined)} className="ml-auto flex size-8 items-center justify-center rounded-lg text-xl text-muted hover:bg-hover hover:text-fg">×</button>
        </div>
        <div className="px-7 pt-1 text-sm text-faint">
          {cost && <>{cost.exact ? '' : '~'}{fmt.n(cost.total)} tokens on every request</>}
          {usage && <> · called {fmt.n(usage.calls)}× in 14 days{usage.errors > 0 && <span className="text-bad"> · {fmt.pct(usage.errorRate)} fail</span>} · p95 {fmt.ms(usage.p95)}</>}
        </div>

        <div className="flex-1 space-y-9 overflow-auto px-7 pt-6 pb-16">
          {(issues.length > 0 || gaps.length > 0) && (
            <section className="space-y-2">
              {[...gaps.map((g) => ({ id: g.id, title: g.title, fix: g.suggestion, bad: g.severity === 'high' })), ...issues.map((i) => ({ id: i.id, title: i.title, fix: i.fix, bad: i.severity === 'error' }))].map((i) => (
                <div key={i.id} className={cx('rounded-xl px-4 py-3 text-sm', i.bad ? 'bg-bad-soft' : 'bg-raised')}>
                  <div className={cx('font-medium', i.bad ? 'text-bad' : 'text-fg')}>{i.title}</div>
                  <div className="mt-0.5 text-muted">{i.fix}</div>
                </div>
              ))}
            </section>
          )}

          <section>
            <div className="flex items-baseline">
              <h3 className="text-sm font-medium text-faint">Description the agent sees</h3>
              {ov?.description !== undefined && <span className="ml-2 text-xs text-accent">edited</span>}
            </div>
            <textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={Math.min(12, Math.max(3, Math.ceil(draft.length / 64)))} className={cx(inputCls, 'mt-2 resize-y text-[14px] leading-relaxed')} />
            <div className="mt-2 flex items-center gap-2">
              {dirty && <Button size="sm" variant="primary" onClick={() => void save({ ...ov, description: draft })}>Save</Button>}
              {ov && <Button size="sm" variant="ghost" onClick={() => void save(null)}>Restore original</Button>}
              <button onClick={() => void save({ ...ov, hidden: !ov?.hidden })} className="ml-auto text-xs text-faint hover:text-fg">
                {ov?.hidden ? 'Hidden from the agent — show' : 'Hide from the agent'}
              </button>
            </div>
            <p className="mt-2 text-xs text-faint">Edits apply to the Playground and Tests, not to your server code.</p>
          </section>

          <TryIt tool={tool} />
        </div>
      </aside>
    </>
  )
}

type Values = Record<string, unknown>
const toInput = (v: unknown) => (v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : v)

function TryIt({ tool }: { tool: ToolInfo }) {
  const { toast } = useApp()
  const props = Object.entries(tool.inputSchema?.properties ?? {})
  const required = new Set(tool.inputSchema?.required ?? [])
  const [plan, setPlan] = useState<Prefill>()
  const [values, setValues] = useState<Values>({})
  /** Where each value came from, until you edit it. */
  const [why, setWhy] = useState<Record<string, string>>({})
  const [result, setResult] = useState<Result>()
  const [busy, setBusy] = useState<'run' | 'ai' | string>()

  const apply = (p: Prefill, overwrite: boolean) => {
    setPlan(p)
    if (!overwrite) return
    setValues(Object.fromEntries(props.map(([k]) => [k, toInput(p.fields[k]?.value)])))
    setWhy(Object.fromEntries(Object.entries(p.fields).flatMap(([k, f]) => (f.value !== undefined && f.why ? [[k, f.why]] : []))))
  }
  useEffect(() => {
    void api.get<Prefill>(`/api/tools/${tool.name}/prefill`).then((p) => apply(p, true)).catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tool.name])

  const set = (k: string, v: unknown, from?: string) => {
    setValues((x) => ({ ...x, [k]: v }))
    setWhy((w) => {
      const { [k]: _, ...rest } = w
      return from ? { ...rest, [k]: from } : rest
    })
  }

  const run = async () => {
    const args: Values = {}
    try {
      for (const [k, s] of props) {
        const v = values[k]
        if (v === '' || v === undefined) continue
        if (s.type === 'number' || s.type === 'integer') args[k] = Number(v)
        else if ((s.type === 'array' || s.type === 'object') && typeof v === 'string') args[k] = JSON.parse(v)
        else args[k] = v
      }
    } catch {
      return toast('One of the JSON fields is invalid', 'bad')
    }
    setBusy('run')
    try {
      setResult(await api.post<Result>('/api/tools/call', { name: tool.name, args }))
      // A new response may hold new real values; keep what's typed.
      void api.get<Prefill>(`/api/tools/${tool.name}/prefill`).then((p) => apply(p, false))
    } catch (e) {
      toast((e as Error).message, 'bad')
    } finally {
      setBusy(undefined)
    }
  }

  const lookup = async (field: string) => {
    setBusy(field)
    try {
      const r = await api.post<{ plan: Prefill; ran: { tool: string; isError: boolean; text: string } }>(`/api/tools/${tool.name}/lookup`, { field })
      setPlan(r.plan)
      const top = r.plan.fields[field]?.candidates[0]
      if (top && !values[field]) set(field, top.value, `from ${top.from}`)
      if (r.ran.isError) toast(`${r.ran.tool} failed: ${r.ran.text}`, 'bad')
      else if (!top) toast(`${r.ran.tool} didn’t return any ${field} values: “${r.ran.text.slice(0, 140)}”`)
    } catch (e) {
      toast((e as Error).message, 'bad')
    } finally {
      setBusy(undefined)
    }
  }

  const fillAi = async () => {
    setBusy('ai')
    try {
      const r = await api.post<{ args: Values; notes: string; dropped: string[] }>(`/api/tools/${tool.name}/fill-ai`, {})
      for (const [k, v] of Object.entries(r.args)) set(k, toInput(v), 'AI')
      const missing = props.filter(([k]) => required.has(k) && r.args[k] === undefined && (values[k] === '' || values[k] === undefined)).map(([k]) => k)
      toast(missing.length ? `Filled. ${missing.join(', ')} still needs a real value.` : 'Filled')
    } catch (e) {
      toast((e as Error).message, 'bad')
    } finally {
      setBusy(undefined)
    }
  }

  return (
    <section>
      <div className="flex items-baseline">
        <h3 className="text-sm font-medium text-faint">Try it</h3>
        {props.length > 0 && (
          <div className="ml-auto flex items-center gap-3 text-xs">
            {plan && <button className="text-faint hover:text-fg" onClick={() => apply(plan, true)}>Reset</button>}
            <button className="flex items-center gap-1.5 text-accent hover:underline disabled:opacity-50" disabled={!!busy} onClick={() => void fillAi()} title="Invents realistic free-text values; references only come from real responses">
              {busy === 'ai' && <Spinner className="size-3" />}Fill with AI
            </button>
          </div>
        )}
      </div>
      <div className="mt-3 space-y-4">
        {props.map(([k, s]) => {
          const f = plan?.fields[k]
          const v = values[k]
          const empty = v === '' || v === undefined
          return (
            <div key={k}>
              <div className="flex items-baseline gap-2 text-sm">
                <span className="mono text-fg">{k}</span>
                {required.has(k) && <span className="text-xs text-faint">required</span>}
                <span className={cx('min-w-0 flex-1 truncate text-right text-xs', s.description ? 'text-faint' : 'text-warn')} title={s.description}>{s.description ?? 'no description'}</span>
              </div>
              {s.enum ? (
                <Combo
                  choice
                  value={String(v ?? '')}
                  onChange={(x) => set(k, x)}
                  candidates={[
                    ...(required.has(k) ? [] : [{ value: '', label: serverDefault(s) ? `Leave out · server uses ${serverDefault(s)}` : 'Leave out', from: '', at: '', count: 0, proven: false }]),
                    ...s.enum.map((x) => ({ value: String(x), label: String(x) === serverDefault(s) ? 'server default' : undefined, from: '', at: '', count: 0, proven: false })),
                  ]}
                  type="text"
                  placeholder={serverDefault(s) ? `Leave out · server uses ${serverDefault(s)}` : 'Leave out'}
                  onEnter={() => void run()}
                />
              ) : s.type === 'boolean' ? (
                <input type="checkbox" className="mt-1" checked={!!v} onChange={(e) => set(k, e.target.checked)} />
              ) : s.type === 'array' || s.type === 'object' ? (
                <textarea rows={3} spellCheck={false} className={cx(inputCls, 'mono mt-1 resize-y')} placeholder={f?.placeholder ?? (s.type === 'array' ? '[ … ]' : '{ … }')} value={String(v ?? '')} onChange={(e) => set(k, e.target.value)} />
              ) : (
                <Combo
                  value={String(v ?? '')}
                  onChange={(x, from) => set(k, x, from)}
                  candidates={f?.candidates ?? []}
                  type={s.type === 'number' || s.type === 'integer' ? 'number' : 'text'}
                  placeholder={f?.placeholder}
                  mono={f?.kind === 'ref'}
                  onEnter={() => void run()}
                />
              )}
              <Hint why={why[k]} f={f} empty={empty} required={required.has(k)} busy={busy === k} onLookup={() => void lookup(k)} />
            </div>
          )
        })}
        {!props.length && <div className="text-sm text-faint">No inputs.</div>}
        <Button variant="primary" onClick={() => void run()} disabled={!!busy}>
          {busy === 'run' ? <Spinner /> : 'Run'}
        </Button>
      </div>
      {result && (
        <div className="mt-4">
          <div className="mb-1.5 text-xs text-faint">
            {result.isError ? <span className="text-bad">Error</span> : 'Result'} · {fmt.ms(result.durationMs)} · ~{fmt.n(result.resultTokens)} tokens returned to the agent
          </div>
          <pre className={cx('mono max-h-96 overflow-auto rounded-xl bg-raised p-4 text-[12.5px] leading-relaxed whitespace-pre-wrap break-words', result.isError ? 'text-bad' : 'text-muted')}>{pretty(result.text)}</pre>
          {result.ui && <UiFrame ui={result.ui} className="mt-3" />}
        </div>
      )}
    </section>
  )
}

/** One quiet line under a field: where its value came from, or how to get a real one. */
function Hint({ why, f, empty, required, busy, onLookup }: { why?: string; f?: FieldPlan; empty: boolean; required: boolean; busy: boolean; onLookup: () => void }) {
  if (why && !empty) return <div className={cx('mt-1 text-xs', why === 'made up' ? 'text-faint' : 'text-muted')}>{why === 'made up' ? 'Made up' : why === 'AI' ? 'Written by AI' : why === 'last call' ? 'From your last call that worked' : cap(why)}</div>
  if (!f || f.kind !== 'ref' || !empty || f.candidates.length) return null
  if (!required) return null
  return (
    <div className="mt-1 flex items-center gap-1.5 text-xs text-faint">
      <span>Needs a real value.</span>
      {f.lookup?.ready ? (
        <button className="flex items-center gap-1 text-accent hover:underline" onClick={onLookup} disabled={busy}>
          {busy && <Spinner className="size-3" />}Look one up with <span className="mono">{f.lookup.tool}</span>
        </button>
      ) : f.lookup ? (
        <span><span className="mono">{f.lookup.tool}</span> needs {f.lookup.missing.join(', ')} first.</span>
      ) : (
        <span>Run a tool that returns one, or paste it.</span>
      )}
    </div>
  )
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/** The value a server falls back to, when its schema or description says ("video (the default)"). */
function serverDefault(s: { enum?: unknown[]; default?: unknown; description?: string }) {
  if (s.default !== undefined) return String(s.default)
  const d = s.description ?? ''
  return s.enum?.map(String).find((v) => new RegExp(`\\b${v}\\b\\s*\\((the )?default\\)|default(s)?( is| to|:)?\\s+\\b${v}\\b|\\b${v}\\b \\(default`, 'i').test(d))
}

/**
 * A text input that also offers real values seen before, or (choice) a picker
 * over fixed options. One menu, in the app's theme, keyboard-friendly.
 */
function Combo({ value, onChange, candidates, type, placeholder, mono, choice, onEnter }: { value: string; onChange: (v: string, from?: string) => void; candidates: Candidate[]; type: string; placeholder?: string; mono?: boolean; choice?: boolean; onEnter: () => void }) {
  const [open, setOpen] = useState(false)
  const [up, setUp] = useState(false)
  const [hi, setHi] = useState(0)
  const [filter, setFilter] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const shown = (choice || !filter || !value ? candidates : candidates.filter((c) => `${c.value} ${c.label ?? ''}`.toLowerCase().includes(value.toLowerCase()))).slice(0, 30)

  const show = () => {
    if (!candidates.length) return
    // Open upward when the sheet has no room below.
    const r = input.current?.getBoundingClientRect()
    if (r) setUp(window.innerHeight - r.bottom < 260 && r.top > window.innerHeight - r.bottom)
    setHi(Math.max(0, shown.findIndex((c) => c.value === value)))
    setOpen(true)
  }
  const pick = (c: Candidate) => {
    onChange(c.value, choice ? undefined : c.proven ? `worked in ${c.from.replace(/^used in /, '')}` : `from ${c.from}`)
    setOpen(false)
    setFilter(false)
  }
  const current = choice ? candidates.find((c) => c.value === value) : undefined

  return (
    <div className="relative mt-1">
      <input
        ref={input}
        type={type}
        readOnly={choice}
        className={cx(inputCls, mono && 'mono text-[12.5px]', candidates.length > 0 && 'pr-8', choice && 'cursor-pointer select-none caret-transparent')}
        value={choice ? (current && current.value ? current.value : '') : value}
        placeholder={placeholder ?? (candidates.length ? `${candidates.length} known value${candidates.length > 1 ? 's' : ''}` : undefined)}
        onChange={(e) => (onChange(e.target.value), setFilter(true), setHi(0), !open && show())}
        onMouseDown={() => (open ? setOpen(false) : show())}
        onBlur={() => (setOpen(false), setFilter(false))}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            if (!open) return show()
            if (shown.length) setHi((h) => (h + (e.key === 'ArrowDown' ? 1 : shown.length - 1)) % shown.length)
          } else if (e.key === 'Enter') {
            e.preventDefault()
            if (open && shown[hi]) pick(shown[hi]!)
            else onEnter()
          } else if (e.key === 'Escape' && open) {
            // Close the menu, not the whole sheet.
            e.stopPropagation()
            setOpen(false)
          } else if (choice && e.key === ' ') {
            e.preventDefault()
            show()
          }
        }}
      />
      {candidates.length > 0 && (
        <button
          tabIndex={-1}
          aria-label="Show values"
          className="absolute inset-y-0 right-0 flex w-8 items-center justify-center text-faint hover:text-fg"
          onMouseDown={(e) => {
            e.preventDefault()
            input.current?.focus()
            if (open) setOpen(false)
            else show()
          }}
        >
          <svg viewBox="0 0 16 16" className={cx('size-3.5 transition-transform', open && 'rotate-180')} fill="none" stroke="currentColor" strokeWidth="1.6"><path d="M4 6l4 4 4-4" /></svg>
        </button>
      )}
      {open && shown.length > 0 && (
        <div className={cx('absolute inset-x-0 z-20 max-h-64 overflow-auto rounded-lg border border-line-strong bg-panel py-1', up ? 'bottom-full mb-1' : 'top-full mt-1')} style={{ boxShadow: 'var(--shadow)' }}>
          {shown.map((c, i) => (
            <button
              key={c.value || '∅'}
              onMouseDown={(e) => (e.preventDefault(), pick(c))}
              onMouseEnter={() => setHi(i)}
              className={cx('flex w-full items-baseline gap-3 px-3 py-1.5 text-left', i === hi && 'bg-hover')}
            >
              {c.value ? <span className={cx('min-w-0 shrink truncate text-fg', choice ? 'text-sm' : 'mono text-[12.5px]')}>{c.value}</span> : null}
              {c.label && <span className={cx('min-w-0 flex-1 truncate text-xs', c.value ? 'text-muted' : 'text-faint')}>{c.label}</span>}
              {c.value === value && choice ? <span className="ml-auto shrink-0 text-xs text-accent">✓</span> : c.from && <span className="ml-auto shrink-0 text-[11px] text-faint">{c.proven ? 'worked before' : c.from}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

const pretty = (t: string) => {
  try {
    return /^\s*[[{]/.test(t) ? JSON.stringify(JSON.parse(t), null, 2) : t
  } catch {
    return t
  }
}
