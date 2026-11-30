// An attempt is one `mcp-dev-studio eval` run, kept with a snapshot of what it tested:
// every skill's text, every tool's description, the overrides. Comparing two
// attempts says what changed and whether it helped, without anyone keeping notes.

import type { HostId, Introspection, Overrides } from '../types.js'
import type { CheckResult, JourneyResult, TrialResult } from './journeys.js'
import type { RunEvent } from '../agent/runner.js'

export interface Snapshot {
  /** Skill id → SKILL.md text. */
  skills: Record<string, string>
  /** Tool name → the description agents saw (overrides applied). */
  tools: Record<string, string>
  overrides: Overrides
}

export interface AttemptResult extends Pick<JourneyResult, 'slug' | 'name' | 'pass' | 'summary' | 'rates' | 'costUsd' | 'checks' | 'error'> {
  /** Failed checks across the runs, most common first, so an agent can read why. */
  failures: { check: string; detail: string; runs: number }[]
  /** Transcripts, in .mcp-dev-studio/runs/<id>.json. */
  runIds: string[]
}

export interface Attempt {
  id: string
  at: string
  note?: string
  source: 'cli' | 'ci' | 'ui'
  server: string
  host: string
  hostId: HostId
  /** Which tests ran, when not all of them. */
  filter?: string
  results: AttemptResult[]
  snapshot?: Snapshot
}

export interface AttemptChanges {
  skills: { id: string; before?: string; after?: string }[]
  tools: { name: string; before?: string; after?: string }[]
}

/** What the studio was testing right now. */
export function snapshotOf(surface: Introspection | undefined, skills: { id: string; content: string }[], overrides: Overrides): Snapshot {
  const tools: Record<string, string> = {}
  for (const t of surface?.tools ?? []) if (!overrides[t.name]?.hidden) tools[t.name] = overrides[t.name]?.description ?? t.description ?? ''
  return { skills: Object.fromEntries(skills.map((s) => [s.id, s.content])), tools, overrides }
}

export function attemptResult(r: JourneyResult): AttemptResult {
  const counts = new Map<string, { check: string; detail: string; runs: number }>()
  for (const t of r.trials) {
    for (const c of t.checks.filter((x: CheckResult) => !x.pass)) {
      const key = `${c.name}\n${c.detail}`
      const cur = counts.get(key) ?? { check: c.name, detail: c.detail, runs: 0 }
      cur.runs++
      counts.set(key, cur)
    }
    if (t.error) {
      const key = `error\n${t.error}`
      const cur = counts.get(key) ?? { check: 'run error', detail: t.error, runs: 0 }
      cur.runs++
      counts.set(key, cur)
    }
  }
  const { slug, name, pass, summary, rates, costUsd, checks, error } = r
  return { slug, name, pass, summary, rates, costUsd, checks, ...(error ? { error } : {}), failures: [...counts.values()].sort((a, b) => b.runs - a.runs), runIds: r.trials.map((t) => t.runId).filter(Boolean) }
}

export function changesBetween(before: Snapshot | undefined, after: Snapshot | undefined): AttemptChanges {
  if (!before || !after) return { skills: [], tools: [] }
  const diff = <K extends string>(a: Record<K, string>, b: Record<K, string>) =>
    [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k as K] !== b[k as K]).sort().map((k) => ({ key: k, before: a[k as K], after: b[k as K] }))
  return {
    skills: diff(before.skills, after.skills).map(({ key, before, after }) => ({ id: key, before, after })),
    tools: diff(before.tools, after.tools).map(({ key, before, after }) => ({ name: key, before, after })),
  }
}

/** Per-test movement between two attempts: 'fixed', 'broke', or how the pass rate moved. */
export function movement(prev: Attempt | undefined, cur: Attempt) {
  return cur.results.map((r) => {
    const p = prev?.results.find((x) => x.slug === r.slug)
    const rate = (x: AttemptResult) => (x.rates.total ? x.rates.passed / x.rates.total : 0)
    return {
      slug: r.slug,
      name: r.name,
      was: p ? `${p.rates.passed}/${p.rates.total}` : null,
      now: `${r.rates.passed}/${r.rates.total}`,
      change: !p ? 'new' : p.pass === r.pass ? (rate(r) > rate(p) ? 'better' : rate(r) < rate(p) ? 'worse' : 'same') : r.pass ? 'fixed' : 'broke',
    }
  })
}

/**
 * A failed run in a few lines: what the agent called (with arguments and errors), what it
 * said, and which checks it missed. Enough to see why it failed without opening the transcript.
 */
export function runDigest(t: Pick<TrialResult, 'checks' | 'verdict' | 'error' | 'events'>) {
  const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s)
  const ends = new Map<string, Extract<RunEvent, { type: 'tool_end' }>>()
  for (const e of t.events ?? []) if (e.type === 'tool_end') ends.set(e.callId, e)
  const calls: string[] = []
  let said = ''
  for (const e of t.events ?? []) {
    if (e.type === 'model_end' && e.text.trim()) said = e.text.trim()
    if (e.type !== 'tool_start' || e.name === 'ToolSearch') continue
    const end = ends.get(e.callId)
    // Your server's tools in full; the agent's own (Skill, Bash…) by name and argument.
    const args = cut(JSON.stringify(e.args), e.kind === 'server' ? 200 : 80)
    const result = !end ? '(no result)' : end.denied ? 'blocked' : end.isError ? `ERROR ${cut(end.text.trim(), 200)}` : e.kind === 'server' ? cut(end.text.trim(), 120) : ''
    calls.push(`${e.name} ${args}${result ? ` → ${result}` : ''}`)
  }
  return {
    failed: t.checks.filter((c) => !c.pass).map((c) => `${c.name}: ${c.detail}`),
    calls,
    said: cut(said, 300),
    ...(t.error ? { error: t.error } : {}),
  }
}
