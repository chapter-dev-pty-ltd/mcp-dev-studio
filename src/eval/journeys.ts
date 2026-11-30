// Tests ("journeys"): a natural prompt (or multi-turn script) run N times in a
// real host, with checks. Agents are non-deterministic, so every result is a
// rate: did it reach for your server, load the skill, and get it right?

import { exec } from 'node:child_process'
import type { Store } from '../store.js'
import { parseFrontmatter, type SkillStore } from '../skills/skills.js'
import type { HostId, Overrides } from '../types.js'
import { addSummaries, emptySummary, type RunEvent, type RunSummary, type SkillRef } from '../agent/runner.js'
import type { JudgeVerdict } from '../agent/judge.js'
import { createSession, judge, type HostDeps } from '../hosts/index.js'

export interface Journey {
  slug: string
  name: string
  prompts: string[]
  /** Skill ids installed for the run; ['*'] = every skill in the project. */
  skills: string[]
  /** Set when this is a trigger test for one skill (shown in that skill's editor). */
  skill?: string
  host?: HostId
  trials?: number
  assertions: {
    /** Must call at least one of your server's tools (default true). */
    usesServer?: boolean
    /** Skills Claude must choose to load. */
    expectSkills?: string[]
    /** Skills Claude must NOT load for this prompt (catches over-broad descriptions). */
    forbidSkills?: string[]
    expectTools?: string[]
    forbidTools?: string[]
    maxTurns?: number
    maxToolCalls?: number
    maxTokens?: number
    judge?: string
    /** How many trials must pass (default: all). */
    minPasses?: number
  }
  createdAt: string
  updatedAt?: string
}

export interface CheckResult {
  name: string
  pass: boolean
  detail: string
}

export interface TrialResult {
  index: number
  pass: boolean
  checks: CheckResult[]
  summary: RunSummary
  verdict?: JudgeVerdict
  error?: string
  runId: string
  durationMs: number
  events?: RunEvent[]
}

export interface Rates {
  total: number
  usedServer: number
  skillLoaded?: number
  skillAvoided?: number
  passed: number
}

export interface JourneyResult {
  slug: string
  name: string
  host: HostId
  pass: boolean
  rates: Rates
  trials: TrialResult[]
  /** Averages per trial. */
  summary: RunSummary
  costUsd: number
  checks: CheckResult[]
  error?: string
  durationMs: number
}

export function slugify(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'journey'
}

export function checkAssertions(j: Pick<Journey, 'assertions'>, s: RunSummary, verdict: JudgeVerdict | undefined, serverName: string, sequence: string[] = s.toolsUsed): CheckResult[] {
  const a = j.assertions
  const checks: CheckResult[] = []
  const host = s.host
  if (a.usesServer !== false) {
    const other = host?.otherTools.map((o) => `${o.name}${o.denied ? ' (blocked)' : ''}`).join(', ')
    checks.push({ name: `uses ${serverName}`, pass: !!host?.usedServer || s.toolCalls > 0, detail: host?.usedServer || s.toolCalls ? `${s.toolCalls} call${s.toolCalls === 1 ? '' : 's'}` : other ? `reached for ${other} instead` : 'never called it' })
  }
  for (const k of a.expectSkills ?? []) {
    const loaded = host?.skillsLoaded.includes(k) ?? false
    checks.push({ name: `loads skill ${k}`, pass: loaded, detail: loaded ? 'loaded' : host?.skillsLoaded.length ? `loaded ${host.skillsLoaded.join(', ')} instead` : 'no skill loaded' })
  }
  for (const k of a.forbidSkills ?? []) {
    const loaded = host?.skillsLoaded.includes(k) ?? false
    checks.push({ name: `doesn’t load skill ${k}`, pass: !loaded, detail: loaded ? 'loaded it anyway' : 'not loaded' })
  }
  for (const t of a.expectTools ?? []) checks.push({ name: `calls ${t}`, pass: sequence.includes(t), detail: sequence.includes(t) ? 'called' : `never called (used: ${sequence.join(', ') || 'nothing'})` })
  for (const t of a.forbidTools ?? []) checks.push({ name: `never calls ${t}`, pass: !sequence.includes(t), detail: sequence.includes(t) ? 'was called' : 'not called' })
  if (a.maxTurns !== undefined) checks.push({ name: `≤ ${a.maxTurns} steps`, pass: s.modelCalls <= a.maxTurns, detail: `${s.modelCalls} steps` })
  if (a.maxToolCalls !== undefined) checks.push({ name: `≤ ${a.maxToolCalls} tool calls`, pass: s.toolCalls <= a.maxToolCalls, detail: `${s.toolCalls} calls` })
  if (a.maxTokens !== undefined) checks.push({ name: `≤ ${a.maxTokens.toLocaleString()} tokens`, pass: s.totalTokens <= a.maxTokens, detail: `${s.totalTokens.toLocaleString()} tokens` })
  if (a.judge) checks.push({ name: 'judge', pass: !!verdict?.pass, detail: verdict ? verdict.reason : 'judge did not run' })
  if (['error', 'refusal', 'max_turns', 'budget'].includes(s.stopReason)) checks.push({ name: 'finishes', pass: false, detail: `stopped: ${s.stopReason}` })
  return checks
}

export interface TrialSpec {
  host?: HostId
  prompts: string[]
  skills: SkillRef[]
  overrides: Overrides
  judge?: string
  label?: string
}

/** One full conversation in the host, then (optionally) a judge. */
/** Restore fixtures for servers whose data lives outside the process. */
export function runReset(command: string, cwd: string) {
  return new Promise<void>((resolve, reject) =>
    exec(command, { cwd, timeout: 120_000 }, (err, _out, stderr) => (err ? reject(new Error(`Reset command failed: ${(stderr || err.message).trim().slice(-300)}`)) : resolve())),
  )
}

export async function runTrial(spec: TrialSpec, deps: HostDeps, onEvent: (e: RunEvent) => void = () => {}) {
  const t0 = Date.now()
  // Each session already gets a fresh server process; this covers external state (DBs, APIs).
  const reset = deps.store.settings().resetCommand.trim()
  if (reset) await runReset(reset, deps.conn.target.kind === 'stdio' ? (deps.conn.target.cwd ?? process.cwd()) : process.cwd())
  const session = createSession({ host: spec.host, skills: spec.skills, overrides: spec.overrides, label: spec.label }, { ...deps, source: 'eval' })
  let error: string | undefined
  try {
    for (const p of spec.prompts) {
      await session.send(p, onEvent)
      if (session.summary.stopReason === 'error') break
    }
  } finally {
    await session.close()
  }
  const runErr = session.events.find((e) => e.type === 'error')
  let verdict: JudgeVerdict | undefined
  if (spec.judge && !runErr) {
    try {
      verdict = await judge(session, spec.judge, deps.store)
      const e: RunEvent = { type: 'judge', verdict }
      session.events.push(e)
      onEvent(e)
    } catch (e) {
      error = `judge failed: ${(e as Error).message}`
    }
  }
  return { session, verdict, error: runErr?.type === 'error' ? runErr.message : error, durationMs: Date.now() - t0 }
}

export function loadSkills(ids: string[], skills?: SkillStore, override?: { id: string; content: string }): SkillRef[] {
  const all = ids.includes('*') ? (skills?.list().map((s) => s.id) ?? []) : ids
  if (override && !all.includes(override.id)) all.push(override.id)
  return all.flatMap((id) => {
    if (override && id === override.id) {
      const name = String(parseFrontmatter(override.content).data.name || id.split('/')[0])
      return [{ name, content: override.content }]
    }
    try {
      const s = skills?.load(id)
      return s ? [{ name: s.name, content: s.content }] : []
    } catch {
      return []
    }
  })
}

export function ratesOf(trials: { summary: RunSummary; pass?: boolean }[], expectSkills?: string[], forbidSkills?: string[]): Rates {
  return {
    total: trials.length,
    usedServer: trials.filter((t) => t.summary.host?.usedServer || t.summary.toolCalls > 0).length,
    skillLoaded: expectSkills?.length ? trials.filter((t) => expectSkills.every((k) => t.summary.host?.skillsLoaded.includes(k))).length : undefined,
    skillAvoided: forbidSkills?.length ? trials.filter((t) => !forbidSkills.some((k) => t.summary.host?.skillsLoaded.includes(k))).length : undefined,
    passed: trials.filter((t) => t.pass).length,
  }
}

export function average(xs: RunSummary[]): RunSummary {
  if (!xs.length) return emptySummary()
  const sum = addSummaries(xs)
  const n = xs.length
  return { ...sum, modelCalls: Math.round(sum.modelCalls / n), toolCalls: Math.round(sum.toolCalls / n), toolErrors: Math.round(sum.toolErrors / n), inputTokens: Math.round(sum.inputTokens / n), outputTokens: Math.round(sum.outputTokens / n), totalTokens: Math.round(sum.totalTokens / n), latencyMs: Math.round(sum.latencyMs / n) }
}

export async function runJourney(
  j: Journey,
  deps: HostDeps & { skills?: SkillStore; trials?: number; host?: HostId; skillOverride?: { id: string; content: string }; onEvent?: (trial: number, e: RunEvent) => void; onTrial?: (t: TrialResult) => void },
): Promise<JourneyResult> {
  const t0 = Date.now()
  const settings = deps.store.settings()
  const host = deps.host ?? j.host ?? settings.host
  const n = Math.max(1, deps.trials ?? j.trials ?? settings.trials)
  const serverName = deps.conn.surface?.server.name ?? 'your server'
  const skills = loadSkills(j.skills ?? [], deps.skills, deps.skillOverride)
  const results: TrialResult[] = new Array(n)
  let next = 0
  const worker = async () => {
    while (next < n) {
      const i = next++
      try {
        const r = await runTrial({ host, prompts: j.prompts, skills, overrides: deps.store.overrides(), judge: j.assertions.judge, label: j.slug }, deps, (e) => deps.onEvent?.(i, e))
        const sequence = r.session.events.flatMap((e) => (e.type === 'tool_start' && e.kind === 'server' ? [e.name] : []))
        const checks = checkAssertions(j, r.session.summary, r.verdict, serverName, sequence)
        const trial: TrialResult = { index: i, pass: checks.every((c) => c.pass) && !r.error, checks, summary: r.session.summary, verdict: r.verdict, error: r.error, runId: r.session.id, durationMs: r.durationMs, events: r.session.events }
        deps.store.saveRun(r.session.id, { ...(r.session.toJSON() as object), journey: j.slug, trial: i, checks, verdict: r.verdict })
        results[i] = trial
        deps.onTrial?.(trial)
      } catch (e) {
        results[i] = { index: i, pass: false, checks: [], summary: emptySummary(), error: (e as Error).message, runId: '', durationMs: 0 }
        deps.onTrial?.(results[i]!)
      }
    }
  }
  // Two hosts at a time: real processes, real servers.
  await Promise.all(Array.from({ length: Math.min(2, n) }, worker))
  const rates = ratesOf(results, j.assertions.expectSkills, j.assertions.forbidSkills)
  const need = Math.min(n, j.assertions.minPasses ?? n)
  const firstFail = results.find((t) => !t.pass)
  return {
    slug: j.slug,
    name: j.name,
    host,
    pass: rates.passed >= need,
    rates,
    trials: results,
    summary: average(results.map((t) => t.summary)),
    costUsd: results.reduce((a, t) => a + (t.summary.host?.costUsd ?? 0), 0),
    checks: firstFail?.checks ?? results[0]?.checks ?? [],
    error: results.every((t) => t.error) ? results[0]?.error : undefined,
    durationMs: Date.now() - t0,
  }
}
