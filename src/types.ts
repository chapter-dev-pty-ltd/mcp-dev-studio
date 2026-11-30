// Types shared by the backend, the CLI and (via copy in ui/src/lib/types.ts) the UI.

export type Target =
  | { kind: 'stdio'; command: string; cwd?: string; env?: Record<string, string> }
  | { kind: 'http'; url: string; headers?: Record<string, string> }

export interface ToolInfo {
  name: string
  title?: string
  description?: string
  inputSchema: JsonSchema
  outputSchema?: JsonSchema
  annotations?: {
    title?: string
    readOnlyHint?: boolean
    destructiveHint?: boolean
    idempotentHint?: boolean
    openWorldHint?: boolean
  }
  _meta?: Record<string, unknown>
}

export interface JsonSchema {
  type?: string | string[]
  description?: string
  properties?: Record<string, JsonSchema>
  required?: string[]
  items?: JsonSchema
  enum?: unknown[]
  [k: string]: unknown
}

export interface Introspection {
  server: { name: string; version: string; instructions?: string }
  tools: ToolInfo[]
  resources: { uri: string; name: string; description?: string; mimeType?: string }[]
  resourceTemplates: { uriTemplate: string; name: string; description?: string }[]
  prompts: { name: string; description?: string; arguments?: { name: string; description?: string; required?: boolean }[] }[]
  fetchedAt: string
  hash: string
}

export type ConnectionStatus = 'idle' | 'connecting' | 'connected' | 'error'

export interface ConnectionState {
  status: ConnectionStatus
  target: Target
  label: string
  demo: boolean
  error?: string
  stderr: string[]
  connectedAt?: string
  generation: number
  /** No server chosen yet: the UI shows the connect screen. */
  unset?: boolean
  /** The server's name in the config it came from (.mcp.json etc.). */
  name?: string
}

/** Per-tool edits applied to what the agent sees, never to the server. */
export interface ToolOverride {
  description?: string
  hidden?: boolean
}
export type Overrides = Record<string, ToolOverride>

export type HostId = 'claude-code' | 'codex' | 'api'

export interface Settings {
  /** Where agents run. claude-code / codex = the real CLI agent; api = bare model with only your tools. */
  host: HostId
  /** Claude Code model ('' = its own default). */
  hostModel: string
  /** Codex model ('' = its own default). */
  codexModel: string
  /** clean = only your server + Claude Code's built-ins; mine = also your own Claude Code setup (other MCP servers, skills, settings). */
  hostSetup: 'clean' | 'mine'
  /** Safety cap per run, in USD (Claude Code --max-budget-usd). */
  maxBudgetUsd: number
  /** Default runs per test. Agents are non-deterministic. */
  trials: number
  /** Shell command run before each test run, for servers whose data lives outside the process (e.g. `npm run db:seed`). */
  resetCommand: string
  // Bare-API host
  provider: 'anthropic' | 'openai'
  model: string
  effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  maxTurns: number
  systemPrompt: string
}

/** One recorded tools/call, from any source. */
export interface TrafficEvent {
  ts: string
  source: 'proxy' | 'host' | 'sandbox' | 'eval' | 'ingest' | 'simulated'
  sessionId: string
  client?: string
  tool: string
  args?: unknown
  durationMs: number
  isError: boolean
  errorText?: string
  resultChars: number
  resultTokens: number
  /** The response text, local only: lifted into the sample cache by the store, never written to traffic. */
  sample?: string
}

/** A test run in progress outside the UI (Claude running `mcp-dev-studio eval` in a terminal, or CI), for the UI to follow. */
export interface LiveRun {
  id: string
  source: 'cli' | 'ci'
  host: string
  startedAt: string
  updatedAt: string
  done: boolean
  tests: { slug: string; name: string; total: number; trials: boolean[]; state: 'waiting' | 'running' | 'done'; pass?: boolean; error?: string }[]
}
