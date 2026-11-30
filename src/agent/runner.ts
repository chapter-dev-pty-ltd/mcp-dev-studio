// Run model shared by every host, plus the bare-API runner.
//
// A "host" is where the agent actually runs. The default is real Claude Code
// (src/hosts/claude-code.ts): your server is one MCP server among Claude
// Code's own tools, MCP tools are deferred behind tool search, and skills load
// only if Claude picks them. The bare-API runner here is the lab: only your
// tools, skills pasted into the system prompt. Both emit the same events.

import { randomUUID } from 'node:crypto'
import type { McpConnection } from '../mcp/connection.js'
import type { Overrides, Settings } from '../types.js'
import type { ModelTool, Provider, ToolCall, Turn, Usage } from './providers.js'
import { judgeRun, type JudgeVerdict } from './judge.js'

export interface SkillRef {
  name: string
  content: string
}

export interface RunConfig extends Pick<Settings, 'provider' | 'model' | 'effort' | 'maxTurns' | 'systemPrompt'> {
  overrides: Overrides
  skills: SkillRef[]
  label?: string
}

export type Flag = 'repeat' | 'retry' | 'loop' | 'bloated' | 'vague_error'

/** server: your MCP server · skill: a skill load · search: tool search · builtin: the host's own tools · other_server: someone else's MCP server */
export type ToolKind = 'server' | 'skill' | 'search' | 'builtin' | 'other_server'

export interface HostInit {
  host: string
  model: string
  serverStatus: string
  skillsInstalled: string[]
  skillsAvailable: number
  toolCount: number
}

export type RunEvent =
  | { type: 'host_init'; init: HostInit }
  | { type: 'turn_start'; turnIndex: number; prompt: string }
  | { type: 'model_start'; step: number }
  | { type: 'model_end'; step: number; latencyMs: number; usage: Usage; text: string; calls: ToolCall[]; stopReason: string; model: string; raw: unknown }
  | { type: 'tool_start'; step: number; callId: string; name: string; args: Record<string, unknown>; kind: ToolKind }
  | { type: 'tool_end'; step: number; callId: string; name: string; durationMs: number; isError: boolean; text: string; resultTokens: number; flags: Flag[]; kind: ToolKind; denied?: boolean; ui?: { uri: string; html: string } }
  | { type: 'turn_end'; turnIndex: number; summary: RunSummary }
  | { type: 'judge'; verdict: JudgeVerdict }
  | { type: 'error'; message: string }

export interface HostStats {
  id: string
  model?: string
  costUsd: number
  /** Did the agent call any of your server's tools? */
  usedServer: boolean
  skillsInstalled: string[]
  skillsLoaded: string[]
  /** Everything else it reached for (Bash, WebSearch, other servers…), and whether it was blocked. */
  otherTools: { name: string; count: number; denied: number }[]
  toolSearches: number
  serverStatus?: string
}

export interface RunSummary {
  modelCalls: number
  /** Calls to *your* server's tools. */
  toolCalls: number
  toolErrors: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  totalTokens: number
  upfrontTokens: number
  latencyMs: number
  stopReason: string
  flags: Partial<Record<Flag, number>>
  /** Your server's tools, in first-use order. */
  toolsUsed: string[]
  finalText: string
  host?: HostStats
}

/** Anything that can hold a conversation with an agent wired to the server. */
export interface HostSession {
  readonly id: string
  readonly hostId: string
  events: RunEvent[]
  prompts: string[]
  summary: RunSummary
  turns?: Turn[]
  send(prompt: string, emit?: (e: RunEvent) => void): Promise<RunSummary>
  close(): Promise<void>
  /** Transcript for the judge. */
  transcript(): string
  toJSON(): unknown
}

export function emptySummary(): RunSummary {
  return { modelCalls: 0, toolCalls: 0, toolErrors: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0, upfrontTokens: 0, latencyMs: 0, stopReason: '', flags: {}, toolsUsed: [], finalText: '' }
}

const clone = (s: RunSummary): RunSummary => structuredClone(s)

/** What changed between two cumulative summaries: one turn's worth. */
export function summaryDelta(before: RunSummary, after: RunSummary, turnTools: string[]): RunSummary {
  const flags: RunSummary['flags'] = {}
  for (const [k, v] of Object.entries(after.flags) as [Flag, number][]) {
    const d = v - (before.flags[k] ?? 0)
    if (d) flags[k] = d
  }
  const d: RunSummary = {
    ...after,
    modelCalls: after.modelCalls - before.modelCalls,
    toolCalls: after.toolCalls - before.toolCalls,
    toolErrors: after.toolErrors - before.toolErrors,
    inputTokens: after.inputTokens - before.inputTokens,
    outputTokens: after.outputTokens - before.outputTokens,
    cacheReadTokens: after.cacheReadTokens - before.cacheReadTokens,
    totalTokens: after.totalTokens - before.totalTokens,
    latencyMs: after.latencyMs - before.latencyMs,
    flags,
    toolsUsed: turnTools,
  }
  if (after.host && before.host) {
    d.host = { ...after.host, costUsd: after.host.costUsd - before.host.costUsd }
  }
  return d
}

/** Sum per-trial / per-prompt summaries. */
export function addSummaries(xs: RunSummary[]): RunSummary {
  const out = emptySummary()
  for (const s of xs) {
    out.modelCalls += s.modelCalls
    out.toolCalls += s.toolCalls
    out.toolErrors += s.toolErrors
    out.inputTokens += s.inputTokens
    out.outputTokens += s.outputTokens
    out.cacheReadTokens += s.cacheReadTokens
    out.totalTokens += s.totalTokens
    out.latencyMs += s.latencyMs
    out.stopReason = s.stopReason
    out.finalText = s.finalText || out.finalText
    for (const t of s.toolsUsed) if (!out.toolsUsed.includes(t)) out.toolsUsed.push(t)
    for (const [k, v] of Object.entries(s.flags) as [Flag, number][]) out.flags[k] = (out.flags[k] ?? 0) + v
  }
  return out
}

export function buildSystem(cfg: RunConfig, instructions?: string) {
  const parts = [cfg.systemPrompt]
  if (instructions) parts.push(`<server_instructions>\n${instructions}\n</server_instructions>`)
  for (const s of cfg.skills) parts.push(`<skill name="${s.name}">\n${s.content.trim()}\n</skill>`)
  return parts.join('\n\n')
}

export function toolsFor(conn: McpConnection, overrides: Overrides): ModelTool[] {
  return (conn.surface?.tools ?? [])
    .filter((t) => !overrides[t.name]?.hidden)
    .map((t) => ({ name: t.name, description: overrides[t.name]?.description ?? t.description ?? '', input_schema: (t.inputSchema ?? { type: 'object' }) as Record<string, unknown> }))
}

export function newSessionId() {
  return `${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}-${randomUUID().slice(0, 6)}`
}

/** Repeat / retry / loop / bloat / vague-error detection, shared by every host. */
export class FlagTracker {
  private seen = new Map<string, number>()
  private lastErr = new Map<string, boolean>()
  /** The same tool failing call after call. */
  private failing = { name: '', n: 0 }
  flags(name: string, args: unknown, isError: boolean, text: string, tokens: number): Flag[] {
    const flags: Flag[] = []
    const key = name + JSON.stringify(args)
    const times = (this.seen.get(key) ?? 0) + 1
    this.seen.set(key, times)
    if (times > 1) flags.push('repeat')
    if (this.lastErr.get(name) === true) flags.push('retry')
    this.lastErr.set(name, isError)
    // Looping means stuck: the same call a third time, or a third failure in a row from
    // one tool. Calling a tool again with new arguments (three to-dos, three customers)
    // is normal work.
    this.failing = !isError ? { name: '', n: 0 } : this.failing.name === name ? { name, n: this.failing.n + 1 } : { name, n: 1 }
    if (times >= 3 || this.failing.n >= 3) flags.push('loop')
    if (tokens > 1500) flags.push('bloated')
    if (isError && text.replace(/^(mcp )?error:?\s*/i, '').trim().length < 16) flags.push('vague_error')
    return flags
  }
}

/** The lab: a bare model with only your tools. Useful for isolating tool design from discovery. */
export class AgentSession implements HostSession {
  readonly id = newSessionId()
  readonly hostId = 'api'
  turns: Turn[] = []
  events: RunEvent[] = []
  prompts: string[] = []
  summary = emptySummary()
  private tracker = new FlagTracker()

  constructor(
    private conn: McpConnection,
    private provider: Provider,
    readonly config: RunConfig,
    private source: 'sandbox' | 'eval' = 'sandbox',
    /** True when this session owns `conn` (a fresh server process just for it). */
    private ownsConnection = false,
  ) {
    this.summary.host = { id: 'api', model: config.model, costUsd: 0, usedServer: false, skillsInstalled: config.skills.map((s) => s.name), skillsLoaded: config.skills.map((s) => s.name), otherTools: [], toolSearches: 0 }
  }

  async send(prompt: string, emit: (e: RunEvent) => void = () => {}): Promise<RunSummary> {
    const out = (e: RunEvent) => {
      this.events.push(e)
      emit(e)
    }
    const before = clone(this.summary)
    const turnTools: string[] = []
    const turnIndex = this.prompts.length
    this.prompts.push(prompt)
    this.turns.push({ role: 'user', text: prompt })
    out({ type: 'turn_start', turnIndex, prompt })
    if (this.ownsConnection && this.conn.state.status !== 'connected') {
      try {
        await this.conn.connect()
      } catch (err) {
        s0(this.summary)
        out({ type: 'error', message: `Couldn't start the server: ${err instanceof Error ? err.message : String(err)}` })
        const delta = summaryDelta(before, this.summary, [])
        out({ type: 'turn_end', turnIndex, summary: delta })
        return delta
      }
    }
    const system = buildSystem(this.config, this.conn.surface?.server.instructions)
    const tools = toolsFor(this.conn, this.config.overrides)
    const s = this.summary
    let steps = 0
    try {
      while (true) {
        if (steps >= this.config.maxTurns) {
          s.stopReason = 'max_turns'
          break
        }
        const step = ++steps
        out({ type: 'model_start', step })
        const t0 = performance.now()
        const reply = await this.provider.chat({ model: this.config.model, system, turns: this.turns, tools, effort: this.config.effort })
        const latencyMs = Math.round(performance.now() - t0)
        if (s.modelCalls === 0) s.upfrontTokens = reply.usage.input + reply.usage.cacheRead + reply.usage.cacheWrite
        s.modelCalls++
        s.inputTokens += reply.usage.input + reply.usage.cacheRead + reply.usage.cacheWrite
        s.cacheReadTokens += reply.usage.cacheRead
        s.outputTokens += reply.usage.output
        s.latencyMs += latencyMs
        s.stopReason = reply.stopReason
        this.turns.push({ role: 'assistant', text: reply.text, calls: reply.calls, raw: reply.raw, provider: this.provider.id })
        out({ type: 'model_end', step, latencyMs, usage: reply.usage, text: reply.text, calls: reply.calls, stopReason: reply.stopReason, model: reply.model, raw: reply.raw })
        if (reply.text) s.finalText = reply.text
        if (reply.stopReason === 'refusal' || !reply.calls.length) break

        const results = await Promise.all(
          reply.calls.map(async (call) => {
            out({ type: 'tool_start', step, callId: call.id, name: call.name, args: call.args, kind: 'server' })
            const r = await this.conn.callTool(call.name, call.args, { source: this.source, sessionId: this.id })
            const flags = this.tracker.flags(call.name, call.args, r.isError, r.text, r.resultTokens)
            s.toolCalls++
            s.host!.usedServer = true
            if (r.isError) s.toolErrors++
            if (!s.toolsUsed.includes(call.name)) s.toolsUsed.push(call.name)
            if (!turnTools.includes(call.name)) turnTools.push(call.name)
            for (const f of flags) s.flags[f] = (s.flags[f] ?? 0) + 1
            s.latencyMs += r.durationMs
            out({ type: 'tool_end', step, callId: call.id, name: call.name, durationMs: r.durationMs, isError: r.isError, text: r.text, resultTokens: r.resultTokens, flags, ui: r.ui, kind: 'server' })
            return { id: call.id, name: call.name, text: r.text.length > 200_000 ? r.text.slice(0, 200_000) + '\n…[truncated by studio at 200k chars]' : r.text, isError: r.isError }
          }),
        )
        this.turns.push({ role: 'tool', results })
      }
    } catch (err) {
      s.stopReason = 'error'
      out({ type: 'error', message: err instanceof Error ? err.message : String(err) })
    }
    s.totalTokens = s.inputTokens + s.outputTokens
    const delta = summaryDelta(before, s, turnTools)
    out({ type: 'turn_end', turnIndex, summary: delta })
    return delta
  }

  async judge(criteria: string, provider: Provider, model: string, emit: (e: RunEvent) => void = () => {}) {
    const verdict = await judgeRun(provider, model, this.transcript(), criteria)
    const e: RunEvent = { type: 'judge', verdict }
    this.events.push(e)
    emit(e)
    return verdict
  }

  transcript() {
    return transcriptFromEvents(this.events)
  }

  async close() {
    if (this.ownsConnection) await this.conn.close()
  }

  toJSON() {
    return { id: this.id, host: this.hostId, config: { ...this.config, skills: this.config.skills.map((s) => s.name) }, prompts: this.prompts, events: this.events.map(stripRaw), summary: this.summary, createdAt: new Date().toISOString() }
  }
}

/** A plain-text transcript any judge can read. Tool results are ground truth. */
export function transcriptFromEvents(events: RunEvent[], maxResult = 1500) {
  const lines: string[] = []
  for (const e of events) {
    if (e.type === 'turn_start') lines.push(`USER: ${e.prompt}`)
    else if (e.type === 'model_end' && e.text) lines.push(`AGENT: ${e.text}`)
    else if (e.type === 'tool_start') lines.push(`AGENT CALLS ${e.kind === 'server' ? '' : `[${e.kind}] `}${e.name}(${JSON.stringify(e.args)})`)
    else if (e.type === 'tool_end') lines.push(`TOOL ${e.name} ${e.denied ? 'BLOCKED' : e.isError ? 'ERROR' : 'RESULT'}: ${e.text.length > maxResult ? e.text.slice(0, maxResult) + '…' : e.text}`)
  }
  return lines.join('\n')
}

function s0(s: RunSummary) {
  s.stopReason = 'error'
}

export function stripRaw(e: RunEvent): RunEvent {
  return e.type === 'model_end' ? { ...e, raw: undefined } : e
}
