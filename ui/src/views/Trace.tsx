// How a run is shown everywhere: a verdict line (did it use your server, did
// a skill load, what else did it reach for), the steps folded away, the answer.
import { useState } from 'react'
import { useApp } from '../lib/state'
import { fmt, type Flag, type JudgeVerdict, type RunEvent, type RunSummary, type ToolKind } from '../lib/api'
import { Spinner, cx } from '../components/ui'
import { UiFrame } from './UiFrame'
import { Markdown } from '../components/Markdown'

type ToolStart = Extract<RunEvent, { type: 'tool_start' }>
type ToolEnd = Extract<RunEvent, { type: 'tool_end' }>
type ModelEnd = Extract<RunEvent, { type: 'model_end' }>
export type HostInitEvent = Extract<RunEvent, { type: 'host_init' }>['init']
export interface Step {
  model?: ModelEnd
  pending: boolean
  tools: { start: ToolStart; end?: ToolEnd }[]
}
export interface TurnView {
  prompt: string
  steps: Step[]
  summary?: RunSummary
  error?: string
}

export function groupEvents(events: RunEvent[]) {
  const turns: TurnView[] = []
  let verdict: JudgeVerdict | undefined
  let init: HostInitEvent | undefined
  for (const e of events) {
    const turn = turns[turns.length - 1]
    const step = turn?.steps[turn.steps.length - 1]
    if (e.type === 'host_init') init = e.init
    else if (e.type === 'turn_start') turns.push({ prompt: e.prompt, steps: [] })
    else if (e.type === 'model_start') turn?.steps.push({ pending: true, tools: [] })
    else if (e.type === 'model_end' && step) Object.assign(step, { model: e, pending: false })
    else if (e.type === 'tool_start') step?.tools.push({ start: e })
    else if (e.type === 'tool_end') {
      for (const s of turn?.steps ?? []) {
        const t = s.tools.find((x) => x.start.callId === e.callId)
        if (t) t.end = e
      }
    } else if (e.type === 'turn_end' && turn) turn.summary = e.summary
    else if (e.type === 'error' && turn) turn.error = e.message
    else if (e.type === 'judge') verdict = e.verdict
  }
  return { turns, verdict, init }
}

const FLAG: Record<Flag, string> = { repeat: 'repeated', retry: 'retried', loop: 'looping', bloated: 'huge result', vague_error: 'unclear error' }

export interface SkillInfo {
  name: string
  description: string
}

/** What happened in one turn, in a sentence or three. */
function Verdict({ turn, server, skills, done, expectSkills }: { turn: TurnView; server: string; skills?: SkillInfo[]; done: boolean; expectSkills?: string[] }) {
  const [why, setWhy] = useState(false)
  const calls = turn.steps.flatMap((s) => s.tools)
  const serverCalls = calls.filter((c) => c.start.kind === 'server')
  const loaded = [...new Set(calls.filter((c) => c.start.kind === 'skill').map((c) => String(c.start.args.skill ?? '')))].filter(Boolean)
  const other = new Map<string, { n: number; blocked: number }>()
  for (const c of calls.filter((c) => c.start.kind === 'builtin' || c.start.kind === 'other_server')) {
    const o = other.get(c.start.name) ?? { n: 0, blocked: 0 }
    o.n++
    if (c.end?.denied) o.blocked++
    other.set(c.start.name, o)
  }
  const failed = serverCalls.filter((c) => c.end?.isError).length
  if (!done && !calls.length) return null
  const pill = 'inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs'
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        {serverCalls.length ? (
          <span className={cx(pill, 'bg-good-soft text-good')}>
            ● Used {server} · {serverCalls.length} call{serverCalls.length > 1 ? 's' : ''}
            {failed > 0 && <span className="text-bad">· {failed} failed</span>}
          </span>
        ) : done ? (
          <span className={cx(pill, 'bg-bad-soft text-bad')}>○ Didn’t use {server}</span>
        ) : null}
        {skills !== undefined &&
          (loaded.length ? (
            loaded.map((k) => (
              <span key={k} className={cx(pill, 'bg-accent-soft text-accent')}>
                ✦ Loaded skill {k}
              </span>
            ))
          ) : done && skills.length ? (
            // Not loading a skill is often right (the question didn't call for one). Only a test that expected one makes it a warning.
            <button onClick={() => setWhy((v) => !v)} className={cx(pill, expectSkills?.length ? 'bg-warn-soft text-warn hover:brightness-110' : 'bg-raised text-muted hover:text-fg')}>
              {expectSkills?.length ? `✦ Didn’t load ${expectSkills.join(' or ')}` : '✦ No skill loaded'} <span className="opacity-70">why?</span>
            </button>
          ) : null)}
        {[...other.entries()].map(([name, o]) => (
          <span key={name} className={cx(pill, 'bg-raised text-muted')} title={o.blocked ? 'Blocked: not approved in the test environment' : undefined}>
            Tried {name}
            {o.n > 1 && ` ×${o.n}`}
            {o.blocked > 0 && <span className="text-faint">(blocked)</span>}
          </span>
        ))}
      </div>
      {why && skills && (
        <div className="enter rounded-xl bg-raised px-4 py-3 text-sm">
          <div className="text-muted">Claude decides from each skill’s name and description alone. None of these looked relevant to the request:</div>
          <ul className="mt-2 space-y-1.5">
            {skills.map((s) => (
              <li key={s.name}>
                <span className="mono text-fg">{s.name}</span>
                <span className={cx('ml-2', s.description ? 'text-faint' : 'text-bad')}>{s.description ? `“${s.description}”` : 'no description, only the name to go on'}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

/** The agent's side of one user turn. */
export function AgentTurn({ turn, running, compact, server, skills, expectSkills }: { turn: TurnView; running?: boolean; compact?: boolean; server: string; skills?: SkillInfo[]; expectSkills?: string[] }) {
  const calls = turn.steps.flatMap((s) => s.tools)
  const texts = turn.steps.map((s) => s.model?.text).filter(Boolean) as string[]
  const done = !!turn.summary
  const answer = done || !running ? turn.summary?.finalText || texts.at(-1) : undefined
  const uis = calls.flatMap((c) => (c.end?.ui ? [c.end.ui] : []))
  const thinking = running && !done
  return (
    <div className="space-y-3">
      <Verdict turn={turn} server={server} skills={skills} done={done} expectSkills={expectSkills} />
      {calls.length > 0 && <Steps steps={turn.steps} running={thinking} compact={compact} />}
      {thinking && !calls.some((c) => !c.end) && (
        <div className="flex items-center gap-2 text-sm text-faint">
          <Spinner /> {calls.length ? 'Working…' : 'Starting…'}
        </div>
      )}
      {uis.map((ui, i) => <UiFrame key={i} ui={ui} />)}
      {answer && <Markdown text={answer} className={cx('leading-relaxed text-fg', compact ? 'text-sm' : 'text-[15px]')} />}
      {turn.error && <div className="rounded-xl bg-bad-soft px-4 py-3 text-sm text-bad">{turn.error}</div>}
      {turn.summary?.stopReason === 'max_turns' && <div className="text-sm text-warn">Stopped after hitting the step limit.</div>}
      {turn.summary?.stopReason === 'budget' && <div className="text-sm text-warn">Stopped at the per-run budget cap (Settings).</div>}
      {turn.summary?.stopReason === 'refusal' && <div className="text-sm text-warn">The model declined this request.</div>}
    </div>
  )
}

function Steps({ steps, running, compact }: { steps: Step[]; running?: boolean; compact?: boolean }) {
  const [open, setOpen] = useState(false)
  const calls = steps.flatMap((s) => s.tools)
  return (
    <div>
      <button onClick={() => setOpen((v) => !v)} className="flex items-center gap-2 text-sm whitespace-nowrap text-muted hover:text-fg">
        {running && calls.some((c) => !c.end) ? <Spinner /> : <span className={cx('inline-block text-faint transition-transform', open && 'rotate-90')}>›</span>}
        {open ? 'Hide steps' : `Show ${calls.length} step${calls.length === 1 ? '' : 's'}`}
      </button>
      {open && (
        <div className={cx('mt-2 space-y-0.5 border-l border-line pl-4', compact ? 'ml-1' : 'ml-1.5')}>
          {steps.map((s, i) => (
            <div key={i} className="space-y-0.5">
              {s.model?.text && s.tools.length > 0 && <div className="py-0.5 text-sm text-faint italic">{s.model.text}</div>}
              {s.tools.map((c) => <CallRow key={c.start.callId} c={c} />)}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

const KIND_ICON: Record<ToolKind, string> = { server: '', skill: '✦', search: '⌕', builtin: '›_', other_server: '◇' }

function CallRow({ c }: { c: Step['tools'][number] }) {
  const [open, setOpen] = useState(false)
  const { showTool } = useApp()
  const e = c.end
  const k = c.start.kind
  const label =
    k === 'skill' ? `Loaded skill ${String(c.start.args.skill ?? '')}` : k === 'search' ? `Looked up tools` : c.start.name
  const detail =
    k === 'search' ? String(c.start.args.query ?? '').replace(/^select:/, '').replace(/mcp__[^_]+__/g, '') : k === 'skill' ? '' : argSummary(c.start.args)
  return (
    <div className="text-sm">
      <button onClick={() => setOpen((v) => !v)} className="flex w-full items-center gap-2 py-0.5 text-left">
        <span className={cx('w-4 shrink-0 text-center text-xs', !e ? '' : e.denied ? 'text-faint' : e.isError ? 'text-bad' : k === 'server' ? 'text-good' : 'text-faint')}>
          {!e ? <Spinner /> : e.denied ? '⊘' : e.isError ? '✕' : KIND_ICON[k] || '✓'}
        </span>
        <span className={cx(k === 'server' ? 'mono text-fg' : k === 'skill' ? 'text-accent' : 'text-muted', k === 'builtin' && 'mono')}>{label}</span>
        <span className="mono min-w-0 flex-1 truncate text-xs text-faint">{detail}</span>
        {e?.denied && <span className="text-xs text-faint">blocked</span>}
        {e && e.flags.map((f) => <span key={f} className={cx('text-xs', f === 'repeat' || f === 'retry' ? 'text-warn' : 'text-bad')}>{FLAG[f]}</span>)}
        {e && k === 'server' && <span className="shrink-0 text-xs text-faint tabular">{fmt.ms(e.durationMs)} · {fmt.k(e.resultTokens)} tok</span>}
      </button>
      {open && (
        <div className="mt-1 mb-2 ml-6 space-y-2">
          {k !== 'skill' && <Block label="Input" text={JSON.stringify(c.start.args, null, 2)} />}
          {e && <Block label={e.denied ? 'Blocked' : e.isError ? 'Error' : 'Output'} text={pretty(e.text)} bad={e.isError && !e.denied} />}
          {k === 'server' && <button onClick={() => showTool(c.start.name)} className="text-xs text-accent hover:underline">Open {c.start.name} →</button>}
        </div>
      )}
    </div>
  )
}

function Block({ label, text, bad }: { label: string; text: string; bad?: boolean }) {
  return (
    <div>
      <div className="mb-1 text-xs text-faint">{label}</div>
      <pre className={cx('mono max-h-72 overflow-auto rounded-lg bg-raised px-3 py-2 text-[12px] leading-relaxed whitespace-pre-wrap break-words', bad ? 'text-bad' : 'text-muted')}>{text}</pre>
    </div>
  )
}

/** One quiet line under an answer. */
export function TurnMeta({ s, children }: { s?: RunSummary; children?: React.ReactNode }) {
  if (!s) return null
  const flags = Object.entries(s.flags).filter(([, n]) => n) as [Flag, number][]
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-faint tabular">
      {s.host?.costUsd ? <span>{fmt.usd(s.host.costUsd)}</span> : null}
      <span>{fmt.n(s.totalTokens)} tokens</span>
      <span>{fmt.ms(s.latencyMs)}</span>
      {flags.map(([f, n]) => <span key={f} className="text-warn">{n}× {FLAG[f]}</span>)}
      {children}
    </div>
  )
}

function argSummary(a: Record<string, unknown>) {
  return Object.entries(a)
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(', ')
    .slice(0, 90)
}
const pretty = (t: string) => {
  try {
    return /^\s*[[{]/.test(t) ? JSON.stringify(JSON.parse(t), null, 2) : t
  } catch {
    return t
  }
}
