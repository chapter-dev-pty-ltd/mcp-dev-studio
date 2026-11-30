// Typed client for the studio's local API.
import type { ConnectionState, Introspection, JsonSchema, LiveRun, Overrides, Settings, ToolInfo } from '../../../src/types'
import type { StoreArea } from '../../../src/store-watch'
import type { ProductMap, Gap, Stage } from '../../../src/analysis/surface'
import type { LintIssue } from '../../../src/analysis/lint'
import type { ToolCost } from '../../../src/analysis/tokens'
import type { RunEvent, RunSummary, Flag, ToolKind, HostStats } from '../../../src/agent/runner'
import type { Journey, JourneyResult, TrialResult, Rates, CheckResult } from '../../../src/eval/journeys'
import type { HostInfo } from '../../../src/hosts/index'
import type { Analytics } from '../../../src/analytics/aggregate'
import type { SkillFile, SkillLint } from '../../../src/skills/skills'
import type { JudgeVerdict } from '../../../src/agent/judge'
import type { Prefill, FieldPlan, Candidate } from '../../../src/analysis/prefill'

export type JsonSchemaLike = JsonSchema
export type { LiveRun, StoreArea, ConnectionState, Introspection, Overrides, Settings, ToolInfo, ProductMap, Gap, Stage, LintIssue, ToolCost, RunEvent, RunSummary, Flag, ToolKind, HostStats, Journey, JourneyResult, TrialResult, Rates, CheckResult, HostInfo, Analytics, SkillFile, SkillLint, JudgeVerdict, Prefill, FieldPlan, Candidate }

export interface AppState {
  version: string
  connection: ConnectionState
  surface?: Introspection
  settings: Settings
  keys: { anthropic: boolean; openai: boolean; anthropicFromEnv: boolean; openaiFromEnv: boolean }
  storeDir: string
  skillsDir: string
  project: string
  /** Private to this machine, or shared with the team in the repo. */
  tests: { shared: boolean; dir: string; canShare: boolean }
}

/** A server found in the project (headers stay on the studio's side). */
export interface ServerCandidate {
  id: string
  name: string
  from: string
  target: { kind: 'http'; url: string; hasHeaders: boolean } | { kind: 'stdio'; command: string; cwd?: string }
  local: boolean
  declared: boolean
  start?: { command: string; cwd: string }
  running?: boolean
  needsToken?: boolean
}

export interface DiscoverResponse {
  project: string
  candidates: ServerCandidate[]
  suggested?: string
  agents: HostInfo[]
  saved: boolean
}

export interface AnalysisResponse {
  connected: boolean
  map: ProductMap
  lint: LintIssue[]
  costs: ToolCost[]
  budget: { tools: number; preamble: number; instructions: number; total: number; exact: boolean; model?: string }
}

export interface SkillWithLint extends SkillFile {
  lint: { issues: SkillLint[]; referenced: string[]; unreferenced: string[]; tokens: { description: number; body: number } }
}

async function req<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : undefined, body: body !== undefined ? JSON.stringify(body) : undefined })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `${res.status} ${res.statusText}`)
  return data as T
}

export const api = {
  get: <T>(url: string) => req<T>('GET', url),
  post: <T>(url: string, body?: unknown) => req<T>('POST', url, body ?? {}),
  put: <T>(url: string, body: unknown) => req<T>('PUT', url, body),
  del: <T>(url: string) => req<T>('DELETE', url),
}

/** POST and consume an NDJSON stream line by line. */
export async function stream(url: string, body: unknown, onLine: (obj: any) => void, signal?: AbortSignal) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal })
  if (!res.ok || !res.body) {
    const data = await res.json().catch(() => ({}))
    throw new Error((data as { error?: string }).error ?? `${res.status}`)
  }
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let nl
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (line) onLine(JSON.parse(line))
    }
  }
  if (buf.trim()) onLine(JSON.parse(buf))
}

export const fmt = {
  n: (x: number) => x.toLocaleString('en-US'),
  k: (x: number) => (x >= 10_000 ? `${(x / 1000).toFixed(0)}k` : x >= 1000 ? `${(x / 1000).toFixed(1)}k` : String(Math.round(x))),
  ms: (x: number) => (x >= 10_000 ? `${(x / 1000).toFixed(0)}s` : x >= 1000 ? `${(x / 1000).toFixed(1)}s` : `${Math.round(x)}ms`),
  pct: (x: number, d = 0) => `${(x * 100).toFixed(d)}%`,
  usd: (x: number) => (x >= 10 ? `$${x.toFixed(0)}` : x >= 0.995 ? `$${x.toFixed(2)}` : x > 0 ? `${Math.max(1, Math.round(x * 100))}¢` : '$0'),
  delta: (a: number, b: number) => {
    const d = b - a
    if (!a) return d ? `+${fmt.k(d)}` : '±0'
    return `${d > 0 ? '+' : d < 0 ? '−' : '±'}${fmt.k(Math.abs(d))} (${d > 0 ? '+' : ''}${((d / a) * 100).toFixed(0)}%)`
  },
  ago: (iso: string) => {
    const s = (Date.now() - new Date(iso).getTime()) / 1000
    return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`
  },
}
