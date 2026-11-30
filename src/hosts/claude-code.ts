// Real Claude Code as the test host.
//
// Each session is one `claude -p` process in a scratch project folder:
//   - your server is attached through `studio proxy` (records every call,
//     applies description overrides / hidden tools to tools/list)
//   - your skills are installed as project skills (.claude/skills/*), so they
//     load only if Claude picks them, exactly like for a real user
//   - nothing is pre-approved except your server's tools; anything else the
//     agent reaches for (Bash, WebFetch…) is blocked and reported
//   - conversation turns go in over stream-json stdin, events come back on
//     stdout and are translated into the studio's run model
//
// "clean" setup: only your server + Claude Code's built-ins (--strict-mcp-config,
// no user settings). "mine": also the developer's own Claude Code setup.

import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import type { Overrides, Target } from '../types.js'
import { estimateTokens } from '../analysis/tokens.js'
import { parseFrontmatter } from '../skills/skills.js'
import {
  emptySummary,
  FlagTracker,
  newSessionId,
  stripRaw,
  summaryDelta,
  transcriptFromEvents,
  type HostInit,
  type HostSession,
  type RunEvent,
  type RunSummary,
  type SkillRef,
  type ToolKind,
} from '../agent/runner.js'
import { JUDGE_SCHEMA, JUDGE_SYSTEM, judgePrompt, normalizeVerdict, type JudgeVerdict } from '../agent/judge.js'

/** The Claude Code binary (override with STUDIO_CLAUDE_BIN, e.g. for tests). Read at call time. */
const claudeBin = () => process.env.STUDIO_CLAUDE_BIN || 'claude'
const STUDIO_BIN = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'mcp-dev-studio.js')
export const live = new Set<ChildProcess>()
// SIGTERM, not SIGKILL: Claude Code then shuts its MCP servers (our proxies) down too.
process.on('exit', () => live.forEach((p) => p.kill('SIGTERM')))

/** The environment `claude` would get from the developer's shell, minus any parent Claude Code session. */
export function hostEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (k === 'CLAUDECODE' || k === 'CLAUDE_PID' || k.startsWith('CLAUDE_CODE_')) delete env[k]
  return env
}

export interface ClaudeCodeStatus {
  /** Installed and signed in: agents can run. */
  available: boolean
  installed: boolean
  version?: string
  /** What's wrong, and the command that fixes it. */
  reason?: string
  fix?: string
}

const run = (args: string[]) =>
  new Promise<{ ok: boolean; out: string }>((resolve) => execFile(claudeBin(), args, { env: hostEnv(), timeout: 15_000 }, (err, stdout) => resolve({ ok: !err, out: String(stdout) })))

let detected: { at: number; value: ClaudeCodeStatus } | undefined
/** Is `claude` installed, and signed in? Free: no model call. Cached for a minute. */
export async function detectClaudeCode(): Promise<ClaudeCodeStatus> {
  if (detected && Date.now() - detected.at < 60_000) return detected.value
  const v = await run(['--version'])
  let value: ClaudeCodeStatus
  if (!v.ok) value = { available: false, installed: false, reason: 'Claude Code isn’t installed. Agents run in it.', fix: 'npm install -g @anthropic-ai/claude-code && claude' }
  else {
    const version = v.out.trim().split(/\s+/)[0]
    // Only `loggedIn` is read. Older CLIs without `auth status` are assumed signed in.
    const auth = await run(['auth', 'status', '--json'])
    let signedIn = true
    try {
      signedIn = !!process.env.ANTHROPIC_API_KEY || (JSON.parse(auth.out) as { loggedIn?: boolean }).loggedIn !== false
    } catch {
      /* unknown: don't block */
    }
    value = signedIn ? { available: true, installed: true, version } : { available: false, installed: true, version, reason: 'Claude Code is installed but not signed in.', fix: 'claude auth login' }
  }
  detected = { at: Date.now(), value }
  return value
}

/**
 * How a host launches the server under test: `studio proxy` in front of it,
 * recording every call and applying overrides. Auth headers travel in env,
 * never argv.
 */
export function proxyServer(cfg: Pick<ClaudeCodeConfig, 'target' | 'overrides' | 'ingestUrl' | 'storeRoot'>, dir: string, sessionId: string) {
  writeFileSync(join(dir, 'overrides.json'), JSON.stringify(cfg.overrides))
  const t = cfg.target
  const args = [
    STUDIO_BIN,
    'proxy',
    ...(t.kind === 'stdio' ? ['--stdio', t.command, ...(t.cwd ? ['--cwd', t.cwd] : [])] : ['--url', t.url]),
    '--session', sessionId,
    '--source', 'host',
    '--samples',
    '--overrides', join(dir, 'overrides.json'),
    ...(cfg.ingestUrl ? ['--ingest', cfg.ingestUrl] : ['--store', cfg.storeRoot ?? join(dir, '.store')]),
  ]
  const env: Record<string, string> = {}
  if (t.kind === 'http' && t.headers && Object.keys(t.headers).length) env.STUDIO_PROXY_HEADERS = JSON.stringify(t.headers)
  if (t.kind === 'stdio' && t.env) Object.assign(env, t.env)
  return { command: process.execPath, args, ...(Object.keys(env).length ? { env } : {}) }
}

export const serverKeyFor = (name: string) => name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'server'
export const skillSlug = (s: SkillRef) => {
  const fm = parseFrontmatter(s.content).data.name
  return String(fm || s.name).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'skill'
}

export interface ClaudeCodeConfig {
  serverName: string
  target: Target
  overrides: Overrides
  skills: SkillRef[]
  model?: string
  maxTurns: number
  maxBudgetUsd: number
  setup: 'clean' | 'mine'
  /** Where the proxy sends traffic: a running studio's /api/ingest, or a store dir. */
  ingestUrl?: string
  storeRoot?: string
  label?: string
}

interface Pending {
  name: string
  kind: ToolKind
  step: number
  args: Record<string, unknown>
  t0: number
}

interface TurnCtx {
  index: number
  emit: (e: RunEvent) => void
  resolve: (s: RunSummary) => void
  before: RunSummary
  tools: string[]
  lastAt: number
}

export class ClaudeCodeSession implements HostSession {
  readonly id = newSessionId()
  readonly hostId = 'claude-code'
  readonly key: string
  events: RunEvent[] = []
  prompts: string[] = []
  summary: RunSummary = emptySummary()
  private proc?: ChildProcess
  private dir?: string
  private turn?: TurnCtx
  private steps = 0
  private lastMsg = ''
  private msgText = ''
  private pending = new Map<string, Pending>()
  private denied = new Set<string>()
  private tracker = new FlagTracker()
  private stderr: string[] = []
  private initSent = false
  private totalCost = 0

  constructor(private cfg: ClaudeCodeConfig) {
    this.key = serverKeyFor(cfg.serverName)
    this.summary.host = { id: 'claude-code', model: cfg.model || undefined, costUsd: 0, usedServer: false, skillsInstalled: cfg.skills.map(skillSlug), skillsLoaded: [], otherTools: [], toolSearches: 0 }
  }

  private start() {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-dev-studio-'))
    this.dir = dir
    for (const s of this.cfg.skills) {
      const d = join(dir, '.claude', 'skills', skillSlug(s))
      mkdirSync(d, { recursive: true })
      writeFileSync(join(d, 'SKILL.md'), s.content)
    }
    const server = proxyServer(this.cfg, dir, this.id)
    writeFileSync(join(dir, 'mcp.json'), JSON.stringify({ mcpServers: { [this.key]: server } }, null, 2), { mode: 0o600 })
    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--mcp-config', join(dir, 'mcp.json'),
      '--allowedTools', `mcp__${this.key}`,
      '--max-turns', String(this.cfg.maxTurns),
      '--max-budget-usd', String(this.cfg.maxBudgetUsd),
      '--no-session-persistence',
      ...(this.cfg.model ? ['--model', this.cfg.model] : []),
      ...(this.cfg.setup === 'clean' ? ['--strict-mcp-config', '--setting-sources', 'project,local'] : []),
    ]
    const proc = spawn(claudeBin(), args, { cwd: dir, env: hostEnv(), stdio: ['pipe', 'pipe', 'pipe'] })
    live.add(proc)
    this.proc = proc
    createInterface({ input: proc.stdout! }).on('line', (line) => {
      if (!line.trim()) return
      try {
        this.onEvent(JSON.parse(line))
      } catch (e) {
        this.stderr.push(`unparseable: ${line.slice(0, 200)} (${(e as Error).message})`)
      }
    })
    proc.stderr!.on('data', (d: Buffer) => this.stderr.push(...d.toString().split('\n').filter(Boolean)))
    proc.on('exit', (code) => {
      live.delete(proc)
      this.proc = undefined
      if (this.turn) this.failTurn(`Claude Code exited (${code ?? 'killed'}). ${this.stderr.slice(-5).join(' ')}`.trim())
    })
    proc.on('error', (err) => this.turn && this.failTurn(`Couldn't start Claude Code: ${err.message}`))
  }

  send(prompt: string, emit: (e: RunEvent) => void = () => {}): Promise<RunSummary> {
    if (this.turn) return Promise.reject(new Error('A turn is already running'))
    if (!this.proc) this.start()
    const index = this.prompts.length
    this.prompts.push(prompt)
    return new Promise<RunSummary>((resolve) => {
      this.turn = { index, emit, resolve, before: structuredClone(this.summary), tools: [], lastAt: performance.now() }
      this.out({ type: 'turn_start', turnIndex: index, prompt })
      this.proc!.stdin!.write(JSON.stringify({ type: 'user', session_id: '', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text: prompt }] } }) + '\n')
    })
  }

  private out(e: RunEvent) {
    this.events.push(e)
    this.turn?.emit(e)
  }

  private kindOf(name: string): { kind: ToolKind; name: string } {
    const prefix = `mcp__${this.key}__`
    if (name.startsWith(prefix)) return { kind: 'server', name: name.slice(prefix.length) }
    if (name === 'Skill') return { kind: 'skill', name }
    if (name === 'ToolSearch') return { kind: 'search', name }
    if (name.startsWith('mcp__')) return { kind: 'other_server', name: name.replace(/^mcp__/, '').replace('__', ' · ') }
    return { kind: 'builtin', name }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private onEvent(e: any) {
    const s = this.summary
    const host = s.host!
    if (e.type === 'system' && e.subtype === 'init' && !this.initSent) {
      this.initSent = true
      const server = (e.mcp_servers ?? []).find((m: { name: string }) => m.name === this.key)
      host.model = e.model
      host.serverStatus = server?.status ?? 'missing'
      const init: HostInit = { host: `Claude Code ${e.claude_code_version ?? ''}`.trim(), model: e.model, serverStatus: host.serverStatus!, skillsInstalled: host.skillsInstalled, skillsAvailable: (e.skills ?? []).length, toolCount: (e.tools ?? []).length }
      this.out({ type: 'host_init', init })
      return
    }
    if (!this.turn) return
    const turn = this.turn
    if (e.type === 'assistant') {
      const m = e.message ?? {}
      if (m.id !== this.lastMsg) {
        this.lastMsg = m.id
        this.msgText = ''
        const step = ++this.steps
        s.modelCalls++
        if (s.modelCalls === 1) s.upfrontTokens = (m.usage?.input_tokens ?? 0) + (m.usage?.cache_read_input_tokens ?? 0) + (m.usage?.cache_creation_input_tokens ?? 0)
        const latencyMs = Math.round(performance.now() - turn.lastAt)
        this.out({ type: 'model_start', step })
        this.out({ type: 'model_end', step, latencyMs, usage: usageOf(m.usage), text: '', calls: [], stopReason: m.stop_reason ?? '', model: m.model ?? '', raw: null })
      }
      for (const b of m.content ?? []) {
        if (b.type === 'text' && b.text) {
          this.msgText += (this.msgText ? '\n' : '') + b.text
          s.finalText = this.msgText
          this.out({ type: 'model_end', step: this.steps, latencyMs: 0, usage: usageOf(m.usage), text: this.msgText, calls: [], stopReason: m.stop_reason ?? '', model: m.model ?? '', raw: null })
        } else if (b.type === 'tool_use') {
          const { kind, name } = this.kindOf(b.name)
          const args = (b.input ?? {}) as Record<string, unknown>
          this.pending.set(b.id, { name, kind, step: this.steps, args, t0: performance.now() })
          this.out({ type: 'tool_start', step: this.steps, callId: b.id, name, args, kind })
        }
      }
      turn.lastAt = performance.now()
      return
    }
    if (e.type === 'user') {
      const content = Array.isArray(e.message?.content) ? e.message.content : []
      for (const b of content) {
        if (b.type !== 'tool_result') continue
        const p = this.pending.get(b.tool_use_id)
        if (!p) continue
        this.pending.delete(b.tool_use_id)
        const { text, ui } = resultContent(b.content)
        const isError = !!b.is_error
        const denied = isError && (this.denied.has(b.tool_use_id) || /permission|haven't granted|has not been granted|requires approval|not allowed|denied/i.test(text))
        const tokens = estimateTokens(text, /^\s*[[{]/.test(text) ? 'json' : 'prose')
        const flags = p.kind === 'server' ? this.tracker.flags(p.name, p.args, isError, text, tokens) : []
        if (p.kind === 'server') {
          s.toolCalls++
          host.usedServer = true
          if (isError) s.toolErrors++
          if (!s.toolsUsed.includes(p.name)) s.toolsUsed.push(p.name)
          if (!turn.tools.includes(p.name)) turn.tools.push(p.name)
          for (const f of flags) s.flags[f] = (s.flags[f] ?? 0) + 1
        } else if (p.kind === 'skill') {
          const skill = String(p.args.skill ?? p.args.command ?? '')
          if (skill && !host.skillsLoaded.includes(skill)) host.skillsLoaded.push(skill)
        } else if (p.kind === 'search') host.toolSearches++
        else {
          const o = host.otherTools.find((x) => x.name === p.name) ?? (host.otherTools.push({ name: p.name, count: 0, denied: 0 }), host.otherTools.at(-1)!)
          o.count++
          if (denied) o.denied++
        }
        this.out({ type: 'tool_end', step: p.step, callId: b.tool_use_id, name: p.name, durationMs: Math.round(performance.now() - p.t0), isError, text, resultTokens: tokens, flags, kind: p.kind, denied, ui })
      }
      turn.lastAt = performance.now()
      return
    }
    if (e.type === 'result') {
      for (const d of e.permission_denials ?? []) this.denied.add(d.tool_use_id)
      const u = e.usage ?? {}
      s.inputTokens += (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
      s.cacheReadTokens += u.cache_read_input_tokens ?? 0
      s.outputTokens += u.output_tokens ?? 0
      s.totalTokens = s.inputTokens + s.outputTokens
      s.latencyMs += e.duration_ms ?? 0
      const perModel = Object.values(e.model_usage_since_last_result ?? {}) as { costUSD?: number }[]
      const turnCost = perModel.length ? perModel.reduce((a, m) => a + (m.costUSD ?? 0), 0) : Math.max(0, (e.total_cost_usd ?? 0) - this.totalCost)
      this.totalCost = e.total_cost_usd ?? this.totalCost + turnCost
      host.costUsd += turnCost
      s.stopReason = e.subtype === 'success' ? (e.stop_reason ?? 'end_turn') : e.subtype === 'error_max_turns' ? 'max_turns' : e.subtype === 'error_max_budget_usd' ? 'budget' : 'error'
      if (typeof e.result === 'string' && e.result) s.finalText = e.result
      if (e.is_error && s.stopReason === 'error') this.out({ type: 'error', message: String(e.result || (e.errors ?? []).join('; ') || e.subtype) })
      this.finishTurn()
    }
  }

  private finishTurn() {
    const turn = this.turn!
    this.turn = undefined
    this.lastMsg = ''
    const delta = summaryDelta(turn.before, this.summary, turn.tools)
    const e: RunEvent = { type: 'turn_end', turnIndex: turn.index, summary: delta }
    this.events.push(e)
    turn.emit(e)
    turn.resolve(delta)
  }

  private failTurn(message: string) {
    this.summary.stopReason = 'error'
    this.out({ type: 'error', message })
    this.finishTurn()
  }

  transcript() {
    return transcriptFromEvents(this.events)
  }

  async close() {
    const p = this.proc
    if (p) {
      p.stdin?.end()
      await new Promise((r) => setTimeout(r, 300))
      if (!p.killed) p.kill()
    }
    if (this.dir) rmSync(this.dir, { recursive: true, force: true })
  }

  toJSON() {
    return { id: this.id, host: this.hostId, config: { serverName: this.cfg.serverName, skills: this.cfg.skills.map((s) => s.name), model: this.summary.host?.model, setup: this.cfg.setup, label: this.cfg.label }, prompts: this.prompts, events: this.events.map(stripRaw), summary: this.summary, createdAt: new Date().toISOString() }
  }
}

function usageOf(u: Record<string, number> | undefined) {
  return { input: u?.input_tokens ?? 0, output: u?.output_tokens ?? 0, cacheRead: u?.cache_read_input_tokens ?? 0, cacheWrite: u?.cache_creation_input_tokens ?? 0 }
}

/** Claude Code's tool_result content → plain text, with any MCP App HTML pulled out. */
function resultContent(content: unknown): { text: string; ui?: { uri: string; html: string } } {
  const blocks: { type?: string; text?: string }[] = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []
  let ui: { uri: string; html: string } | undefined
  const parts: string[] = []
  for (const b of blocks) {
    const t = b.text ?? (b.type ? `[${b.type}]` : '')
    const m = /^\[Resource from [^\]]*? at ([^\]\s]+)\]\s*(<!doctype html[\s\S]*|<html[\s\S]*)$/i.exec(t)
    if (m) {
      ui = { uri: m[1]!, html: m[2]! }
      parts.push(`[UI resource ${m[1]} shown to the user]`)
    } else parts.push(t)
  }
  return { text: parts.join('\n'), ui }
}

/** One-shot, tool-less Claude Code call (judging, skill polishing). Uses the developer's plan; no API key. */
export async function askClaudeCode(prompt: string, opts: { system?: string; model?: string; jsonSchema?: object } = {}): Promise<{ result: string; structured?: unknown }> {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-dev-studio-ask-'))
  try {
    const args = [
      '-p', prompt,
      '--output-format', 'json',
      ...(opts.jsonSchema ? ['--json-schema', JSON.stringify(opts.jsonSchema)] : []),
      ...(opts.system ? ['--append-system-prompt', opts.system] : []),
      '--tools', '',
      '--strict-mcp-config',
      '--setting-sources', 'local',
      '--disable-slash-commands',
      '--no-session-persistence',
      '--max-turns', '3',
      ...(opts.model ? ['--model', opts.model] : []),
    ]
    const stdout = await new Promise<string>((resolve, reject) => {
      const p = spawn(claudeBin(), args, { cwd: dir, env: hostEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
      live.add(p)
      let out = ''
      let err = ''
      p.stdout!.on('data', (d: Buffer) => (out += d))
      p.stderr!.on('data', (d: Buffer) => (err += d))
      p.on('exit', (code) => (live.delete(p), code === 0 ? resolve(out) : reject(new Error(`Claude Code exited ${code}: ${(err || out).trim().slice(-300)}`))))
      p.on('error', reject)
    })
    const res = JSON.parse(stdout) as { result?: string; structured_output?: unknown; is_error?: boolean }
    if (res.is_error) throw new Error(res.result || 'Claude Code returned an error')
    return { result: res.result ?? '', structured: res.structured_output }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Grade a transcript with Claude Code itself: no API key needed. */
export async function judgeWithClaudeCode(transcript: string, criteria: string, model = 'haiku'): Promise<JudgeVerdict> {
  const r = await askClaudeCode(judgePrompt(transcript, criteria), { system: JUDGE_SYSTEM, model, jsonSchema: JUDGE_SCHEMA })
  if (r.structured && typeof r.structured === 'object') return normalizeVerdict(r.structured as JudgeVerdict)
  const m = /\{[\s\S]*\}/.exec(r.result)
  if (!m) throw new Error(`judge gave no verdict: ${r.result.slice(0, 200)}`)
  return normalizeVerdict(JSON.parse(m[0]))
}
