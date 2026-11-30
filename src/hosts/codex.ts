// Real Codex (OpenAI's coding agent CLI) as a test host.
//
// Each conversation is a Codex thread in a scratch folder:
//   - your server is attached through `studio proxy` with -c mcp_servers.<key>…
//   - your skills are installed in .agents/skills/, where Codex finds project
//     skills. Codex loads a skill by reading its SKILL.md with a shell command,
//     so that read is what counts as "loaded".
//   - read-only sandbox, approvals never: nothing gets written or escalated.
//     Shell reads are how Codex works, so they're allowed and reported.
//   - turn 1 is `codex exec --json`, later turns `codex exec resume <thread>`.
//     The thread is deleted from Codex's history when the conversation closes.
//
// "clean" setup: --ignore-user-config (your Codex login, none of your config,
// MCP servers or profiles). "mine": your normal Codex config too.

import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { estimateTokens } from '../analysis/tokens.js'
import { emptySummary, FlagTracker, newSessionId, stripRaw, summaryDelta, transcriptFromEvents, type HostSession, type RunEvent, type RunSummary, type ToolKind } from '../agent/runner.js'
import { hostEnv, live, proxyServer, serverKeyFor, skillSlug, type ClaudeCodeConfig } from './claude-code.js'

const codexBin = () => process.env.STUDIO_CODEX_BIN || 'codex'

export interface CodexStatus {
  available: boolean
  installed: boolean
  version?: string
  reason?: string
  fix?: string
}

const run = (args: string[]) => new Promise<{ ok: boolean; out: string }>((resolve) => execFile(codexBin(), args, { env: hostEnv(), timeout: 15_000 }, (err, stdout, stderr) => resolve({ ok: !err, out: `${stdout}${stderr}` })))

let detected: { at: number; value: CodexStatus } | undefined
/** Is `codex` installed and signed in? Free: no model call. Cached for a minute. */
export async function detectCodex(): Promise<CodexStatus> {
  if (detected && Date.now() - detected.at < 60_000) return detected.value
  const v = await run(['--version'])
  let value: CodexStatus
  if (!v.ok) value = { available: false, installed: false, reason: 'Codex isn’t installed.', fix: 'npm install -g @openai/codex && codex login' }
  else {
    const version = /(\d+\.\d+\.\d+\S*)/.exec(v.out)?.[1]
    const auth = await run(['login', 'status'])
    value = auth.ok && /logged in/i.test(auth.out) ? { available: true, installed: true, version } : { available: false, installed: true, version, reason: 'Codex is installed but not signed in.', fix: 'codex login' }
  }
  detected = { at: Date.now(), value }
  return value
}

/** TOML for a -c override: strings and string arrays/tables, JSON-quoted (valid TOML basic strings). */
const toml = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(toml).join(',')}]` : v && typeof v === 'object' ? `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}=${toml(x)}`).join(',')}}` : JSON.stringify(String(v))

interface Pending {
  name: string
  kind: ToolKind
  step: number
  args: Record<string, unknown>
  t0: number
}

const SKILL_READ = /\.agents\/skills\/([^/\s'"]+)\/SKILL\.md/

export class CodexSession implements HostSession {
  readonly id = newSessionId()
  readonly hostId = 'codex'
  readonly key: string
  events: RunEvent[] = []
  prompts: string[] = []
  summary: RunSummary = emptySummary()
  private dir?: string
  private thread?: string
  private proc?: ChildProcess
  private busy = false
  private steps = 0
  private lastWasTool = false
  private pending = new Map<string, Pending>()
  private tracker = new FlagTracker()
  private stderr: string[] = []
  private initSent = false

  constructor(private cfg: ClaudeCodeConfig) {
    this.key = serverKeyFor(cfg.serverName).replace(/-/g, '_')
    this.summary.host = { id: 'codex', model: cfg.model || undefined, costUsd: 0, usedServer: false, skillsInstalled: cfg.skills.map(skillSlug), skillsLoaded: [], otherTools: [], toolSearches: 0 }
  }

  private setup() {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-dev-studio-codex-'))
    this.dir = dir
    for (const s of this.cfg.skills) {
      const d = join(dir, '.agents', 'skills', skillSlug(s))
      mkdirSync(d, { recursive: true })
      writeFileSync(join(d, 'SKILL.md'), s.content)
    }
    return dir
  }

  /** The server's env (e.g. its auth headers), handed to Codex through its own environment. */
  private serverEnv() {
    return proxyServer(this.cfg, this.dir!, this.id).env ?? {}
  }

  private args(prompt: string) {
    const server = proxyServer(this.cfg, this.dir!, this.id)
    const k = `mcp_servers.${this.key}`
    const common = [
      '--json',
      '--skip-git-repo-check',
      '-c', 'sandbox_mode="read-only"',
      '-c', 'approval_policy="never"',
      '-c', `${k}.command=${toml(server.command)}`,
      '-c', `${k}.args=${toml(server.args)}`,
      // Your server's tools run without asking, like a user who trusts it (Claude Code: --allowedTools).
      '-c', `${k}.default_tools_approval_mode="approve"`,
      // Only the variable names go on the command line; the values (auth headers) travel in the environment, out of `ps`.
      ...(server.env ? ['-c', `${k}.env_vars=${toml(Object.keys(server.env))}`] : []),
      ...(this.cfg.setup === 'clean' ? ['--ignore-user-config'] : []),
      ...(this.cfg.model ? ['-m', this.cfg.model] : []),
    ]
    return this.thread ? ['exec', 'resume', ...common, this.thread, prompt] : ['exec', ...common, prompt]
  }

  send(prompt: string, emit: (e: RunEvent) => void = () => {}): Promise<RunSummary> {
    if (this.busy) return Promise.reject(new Error('A turn is already running'))
    this.busy = true
    const dir = this.dir ?? this.setup()
    const index = this.prompts.length
    this.prompts.push(prompt)
    const before = structuredClone(this.summary)
    const turnTools: string[] = []
    const out = (e: RunEvent) => (this.events.push(e), emit(e))
    out({ type: 'turn_start', turnIndex: index, prompt })
    let lastAt = performance.now()
    const t0 = performance.now()
    let done = false
    let turnSteps = 0

    return new Promise<RunSummary>((resolve) => {
      const finish = (stopReason: string, error?: string) => {
        if (done) return
        done = true
        this.busy = false
        const s = this.summary
        s.stopReason = stopReason
        s.latencyMs += Math.round(performance.now() - t0)
        if (error) out({ type: 'error', message: error })
        const delta = summaryDelta(before, s, turnTools)
        const e: RunEvent = { type: 'turn_end', turnIndex: index, summary: delta }
        this.events.push(e)
        emit(e)
        resolve(delta)
      }
      const proc = spawn(codexBin(), this.args(prompt), { cwd: dir, env: { ...hostEnv(), ...this.serverEnv() }, stdio: ['ignore', 'pipe', 'pipe'] })
      live.add(proc)
      this.proc = proc
      proc.stderr!.on('data', (d: Buffer) => this.stderr.push(...d.toString().split('\n').filter(Boolean)))
      proc.on('error', (err) => finish('error', `Couldn't start Codex: ${err.message}`))
      proc.on('exit', (code) => {
        live.delete(proc)
        if (this.proc === proc) this.proc = undefined
        if (!done) finish(code === 0 ? 'end_turn' : 'error', code === 0 ? undefined : `Codex exited (${code ?? 'killed'}). ${this.stderr.filter((l) => !/Reading additional input/.test(l)).slice(-5).join(' ')}`.trim())
      })

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      createInterface({ input: proc.stdout! }).on('line', (line) => {
        if (!line.trim()) return
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let e: any
        try {
          e = JSON.parse(line)
        } catch {
          return
        }
        const s = this.summary
        const host = s.host!
        if (e.type === 'thread.started') {
          this.thread ??= e.thread_id
          if (!this.initSent) {
            this.initSent = true
            out({ type: 'host_init', init: { host: 'Codex', model: this.cfg.model || 'default', serverStatus: 'connected', skillsInstalled: host.skillsInstalled, skillsAvailable: host.skillsInstalled.length, toolCount: 0 } })
          }
          return
        }
        const step = () => {
          this.steps++
          turnSteps++
          s.modelCalls++
          out({ type: 'model_start', step: this.steps })
          if (turnSteps > this.cfg.maxTurns) {
            proc.kill('SIGTERM')
            finish('max_turns')
          }
        }
        const item = e.item
        if (e.type === 'item.started' && item && (item.type === 'mcp_tool_call' || item.type === 'command_execution' || item.type === 'web_search')) {
          if (!this.lastWasTool) step()
          this.lastWasTool = true
          let p: Pending
          if (item.type === 'mcp_tool_call') {
            const ours = item.server === this.key
            p = { name: ours ? item.tool : `${item.server} · ${item.tool}`, kind: ours ? 'server' : 'other_server', step: this.steps, args: item.arguments ?? {}, t0: performance.now() }
          } else if (item.type === 'command_execution' && SKILL_READ.test(item.command ?? '')) {
            p = { name: 'Skill', kind: 'skill', step: this.steps, args: { skill: SKILL_READ.exec(item.command)![1] }, t0: performance.now() }
          } else if (item.type === 'command_execution') {
            p = { name: 'shell', kind: 'builtin', step: this.steps, args: { command: String(item.command ?? '').replace(/^\/bin\/\w+ -lc /, '') }, t0: performance.now() }
          } else p = { name: 'web_search', kind: 'builtin', step: this.steps, args: { query: item.query ?? '' }, t0: performance.now() }
          this.pending.set(item.id, p)
          out({ type: 'tool_start', step: p.step, callId: item.id, name: p.name, args: p.args, kind: p.kind })
          return
        }
        if (e.type === 'item.completed' && item) {
          if (item.type === 'agent_message') {
            step()
            this.lastWasTool = false
            s.finalText = item.text ?? ''
            out({ type: 'model_end', step: this.steps, latencyMs: Math.round(performance.now() - lastAt), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, text: item.text ?? '', calls: [], stopReason: '', model: this.cfg.model || 'codex', raw: null })
            lastAt = performance.now()
            return
          }
          const p = this.pending.get(item.id)
          if (!p) return
          this.pending.delete(item.id)
          let text: string
          let isError: boolean
          let denied = false
          if (item.type === 'mcp_tool_call') {
            const content = (item.result?.content ?? []) as { type: string; text?: string }[]
            text = item.error ? String(item.error.message ?? item.error) : content.map((c) => c.text ?? `[${c.type}]`).join('\n')
            isError = !!item.error || !!item.result?.is_error || !!item.result?.isError
            denied = isError && /approval|declined|denied|cancel/i.test(text)
          } else {
            text = String(item.aggregated_output ?? '')
            isError = item.exit_code !== 0 && item.exit_code !== undefined && item.exit_code !== null
            denied = isError && /sandbox|not permitted|read-only|denied/i.test(text)
          }
          const tokens = estimateTokens(text, /^\s*[[{]/.test(text) ? 'json' : 'prose')
          const flags = p.kind === 'server' ? this.tracker.flags(p.name, p.args, isError, text, tokens) : []
          if (p.kind === 'server') {
            s.toolCalls++
            host.usedServer = true
            if (isError) s.toolErrors++
            if (!s.toolsUsed.includes(p.name)) s.toolsUsed.push(p.name)
            if (!turnTools.includes(p.name)) turnTools.push(p.name)
            for (const f of flags) s.flags[f] = (s.flags[f] ?? 0) + 1
          } else if (p.kind === 'skill') {
            const skill = String(p.args.skill)
            if (!host.skillsLoaded.includes(skill)) host.skillsLoaded.push(skill)
          } else {
            const o = host.otherTools.find((x) => x.name === p.name) ?? (host.otherTools.push({ name: p.name, count: 0, denied: 0 }), host.otherTools.at(-1)!)
            o.count++
            if (denied) o.denied++
          }
          out({ type: 'tool_end', step: p.step, callId: item.id, name: p.name, durationMs: Math.round(performance.now() - p.t0), isError, text, resultTokens: tokens, flags, kind: p.kind, denied })
          return
        }
        if (e.type === 'turn.completed') {
          const u = e.usage ?? {}
          if (index === 0 && !s.upfrontTokens) s.upfrontTokens = 0
          s.inputTokens += u.input_tokens ?? 0
          s.cacheReadTokens += u.cached_input_tokens ?? 0
          s.outputTokens += (u.output_tokens ?? 0) + (u.reasoning_output_tokens ?? 0)
          s.totalTokens = s.inputTokens + s.outputTokens
          finish('end_turn')
          return
        }
        if (e.type === 'turn.failed' || e.type === 'error') {
          const msg = String(e.error?.message ?? e.message ?? 'Codex failed')
          // Codex reports MCP startup problems as errors; surface them as a server problem.
          if (/mcp/i.test(msg) && msg.includes(this.key)) host.serverStatus = 'failed'
          if (e.type === 'turn.failed') finish('error', msg)
          else out({ type: 'error', message: msg })
        }
      })
    })
  }

  transcript() {
    return transcriptFromEvents(this.events)
  }

  async close() {
    this.proc?.kill('SIGTERM')
    if (this.dir) rmSync(this.dir, { recursive: true, force: true })
    // Keep the developer's Codex history clean.
    if (this.thread) await new Promise((r) => execFile(codexBin(), ['delete', '--force', this.thread!], { env: hostEnv(), timeout: 15_000 }, r))
  }

  toJSON() {
    return { id: this.id, host: this.hostId, config: { serverName: this.cfg.serverName, skills: this.cfg.skills.map((s) => s.name), model: this.summary.host?.model, setup: this.cfg.setup, label: this.cfg.label }, prompts: this.prompts, events: this.events.map(stripRaw), summary: this.summary, createdAt: new Date().toISOString() }
  }
}

/** One-shot Codex call with a JSON answer (judging, fills), for people who don't have Claude Code. */
export async function askCodex(prompt: string, opts: { system?: string; jsonSchema?: object } = {}): Promise<{ result: string; structured?: unknown }> {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-dev-studio-codex-ask-'))
  try {
    const args = ['exec', '--json', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '-s', 'read-only', '-c', 'approval_policy="never"', '-o', join(dir, 'out.txt')]
    if (opts.jsonSchema) {
      writeFileSync(join(dir, 'schema.json'), JSON.stringify(opts.jsonSchema))
      args.push('--output-schema', join(dir, 'schema.json'))
    }
    args.push(`${opts.system ? `${opts.system}\n\n` : ''}${prompt}\n\nDon't run any commands; answer directly.`)
    await new Promise<void>((resolve, reject) => {
      const p = spawn(codexBin(), args, { cwd: dir, env: hostEnv(), stdio: ['ignore', 'ignore', 'pipe'] })
      live.add(p)
      let err = ''
      p.stderr!.on('data', (d: Buffer) => (err += d))
      p.on('exit', (code) => (live.delete(p), code === 0 ? resolve() : reject(new Error(`Codex exited ${code}: ${err.trim().slice(-300)}`))))
      p.on('error', reject)
    })
    const { readFileSync } = await import('node:fs')
    const result = readFileSync(join(dir, 'out.txt'), 'utf8').trim()
    let structured: unknown
    if (opts.jsonSchema) {
      try {
        structured = JSON.parse(/\{[\s\S]*\}/.exec(result)?.[0] ?? result)
      } catch {
        /* caller falls back to the text */
      }
    }
    return { result, structured }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
