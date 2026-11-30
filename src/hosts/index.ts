// Host registry: where agents run, and how to grade them.

import { McpConnection } from '../mcp/connection.js'
import type { Store } from '../store.js'
import type { HostId, Overrides, Settings } from '../types.js'
import { AgentSession, type HostSession, type SkillRef } from '../agent/runner.js'
import { providerFor } from '../agent/providers.js'
import { judgeRun, type JudgeVerdict } from '../agent/judge.js'
import { askClaudeCode, ClaudeCodeSession, detectClaudeCode } from './claude-code.js'
import { askCodex, CodexSession, detectCodex } from './codex.js'
import { JUDGE_SCHEMA, JUDGE_SYSTEM, judgePrompt, normalizeVerdict } from '../agent/judge.js'

export interface HostInfo {
  id: HostId
  label: string
  available: boolean
  detail: string
  /** A command that makes it available, when there is one. */
  fix?: string
}

export async function detectHosts(store: Store): Promise<HostInfo[]> {
  const [cc, cx] = await Promise.all([detectClaudeCode(), detectCodex()])
  const s = store.settings()
  const key = store.apiKey(s.provider)
  return [
    { id: 'claude-code', label: 'Claude Code', available: cc.available, detail: cc.available ? `v${cc.version} · real Claude Code with your server and skills installed` : cc.reason!, fix: cc.fix },
    { id: 'codex', label: 'Codex', available: cx.available, detail: cx.available ? `v${cx.version} · real Codex with your server and skills installed` : cx.reason!, fix: cx.fix },
    { id: 'api', label: 'Bare model', available: !!key, detail: key ? `${s.model} with only your tools. Skills are pasted into the prompt.` : `Needs an ${s.provider === 'anthropic' ? 'Anthropic' : 'OpenAI'} API key` },
  ]
}

export interface SessionSpec {
  host?: HostId
  skills: SkillRef[]
  overrides: Overrides
  label?: string
  settings?: Partial<Settings>
}

export interface HostDeps {
  conn: McpConnection
  store: Store
  /** Running studio's ingest endpoint; when absent (CLI), the proxy writes to the store. */
  ingestUrl?: string
  source?: 'sandbox' | 'eval'
}

export function createSession(spec: SessionSpec, deps: HostDeps): HostSession {
  const s = { ...deps.store.settings(), ...spec.settings }
  const host = spec.host ?? s.host
  const surface = deps.conn.surface
  if (!surface) throw Object.assign(new Error('Not connected to an MCP server'), { status: 503 })
  if (host === 'claude-code' || host === 'codex') {
    return new (host === 'codex' ? CodexSession : ClaudeCodeSession)({
      serverName: surface.server.name,
      target: deps.conn.target,
      overrides: spec.overrides,
      skills: spec.skills,
      model: (host === 'codex' ? s.codexModel : s.hostModel) || undefined,
      maxTurns: s.maxTurns,
      maxBudgetUsd: s.maxBudgetUsd,
      setup: s.hostSetup,
      ingestUrl: deps.ingestUrl,
      storeRoot: deps.store.root,
      label: spec.label,
    })
  }
  const key = deps.store.apiKey(s.provider)
  if (!key) throw Object.assign(new Error(`The bare-model host needs an ${s.provider} API key (Settings).`), { status: 400 })
  // A fresh server process per session, so runs never see each other's data.
  const own = new McpConnection(deps.conn.target, { watch: [], poll: false, onTraffic: (e) => deps.store.appendTraffic([e]) })
  return new AgentSession(own, providerFor(s.provider, key), { ...s, overrides: spec.overrides, skills: spec.skills, label: spec.label }, deps.source ?? 'sandbox', true)
}

/**
 * A one-shot, tool-less answer from whichever agent CLI the developer has:
 * Claude Code first, else Codex. Runs on their plan; no API key needed.
 */
export async function askAgent(prompt: string, opts: { system?: string; jsonSchema?: object; prefer?: HostId; small?: boolean } = {}): Promise<{ result: string; structured?: unknown }> {
  const [cc, cx] = await Promise.all([detectClaudeCode(), detectCodex()])
  const useCodex = cx.available && (!cc.available || opts.prefer === 'codex')
  if (useCodex) return askCodex(prompt, opts)
  if (!cc.available) throw Object.assign(new Error(`${cc.reason} (or install Codex). Run: ${cc.fix}`), { status: 400 })
  return askClaudeCode(prompt, { ...opts, model: opts.small ? 'haiku' : undefined })
}

export async function anyAgentAvailable() {
  const [cc, cx] = await Promise.all([detectClaudeCode(), detectCodex()])
  return cc.available || cx.available
}

/** Grade on the same footing as the run: agent runs are graded by an agent on the developer's plan (no key needed). */
export async function judge(session: HostSession, criteria: string, store: Store): Promise<JudgeVerdict> {
  const s = store.settings()
  const key = store.apiKey(s.provider)
  if (session.hostId !== 'api' || !key) {
    try {
      const r = await askAgent(judgePrompt(session.transcript(), criteria), { system: JUDGE_SYSTEM, jsonSchema: JUDGE_SCHEMA, prefer: session.hostId as HostId, small: true })
      if (r.structured && typeof r.structured === 'object') return normalizeVerdict(r.structured as JudgeVerdict)
      const m = /\{[\s\S]*\}/.exec(r.result)
      if (!m) throw new Error(`judge gave no verdict: ${r.result.slice(0, 200)}`)
      return normalizeVerdict(JSON.parse(m[0]))
    } catch (e) {
      if (!key) throw e
    }
  }
  return judgeRun(providerFor(s.provider, key!), s.model, session.transcript(), criteria)
}
