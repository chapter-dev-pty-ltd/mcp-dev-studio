// One live connection to the MCP server under test.
//
// - stdio: spawns the command; restarts it when watched files change.
// - http:  Streamable HTTP, falling back to legacy SSE; polls tools/list so a
//          server restart or schema change shows up without a click.
// - Both:  re-introspect on notifications/*/list_changed, emit 'surface' with
//          a diff whenever the hash changes, auto-reconnect on unexpected close.

import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, statSync, watch, type FSWatcher } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import {
  ToolListChangedNotificationSchema,
  ResourceListChangedNotificationSchema,
  PromptListChangedNotificationSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js'
import type { ConnectionState, Introspection, Target, ToolInfo, TrafficEvent } from '../types.js'
import { estimateTokens } from '../analysis/tokens.js'

export interface SurfaceDiff {
  added: string[]
  removed: string[]
  changed: string[]
}

export interface ToolCallOutcome {
  result: CallToolResult
  durationMs: number
  text: string
  isError: boolean
  ui?: { uri: string; html: string }
  resultTokens: number
}

/** Split "node ./server.js --flag 'a b'" into argv, honouring quotes. */
export function splitCommand(cmd: string): string[] {
  const out: string[] = []
  let cur = ''
  let quote: string | null = null
  for (const ch of cmd.trim()) {
    if (quote) {
      if (ch === quote) quote = null
      else cur += ch
    } else if (ch === '"' || ch === "'") quote = ch
    else if (/\s/.test(ch)) {
      if (cur) out.push(cur), (cur = '')
    } else cur += ch
  }
  if (cur) out.push(cur)
  return out
}

/** Files worth watching for a stdio command: any argv entry that exists on disk. */
export function watchPathsFor(target: Target): string[] {
  if (target.kind !== 'stdio') return []
  const cwd = target.cwd ?? process.cwd()
  return splitCommand(target.command)
    .slice(1)
    .map((a) => resolve(cwd, a))
    .filter((p) => existsSync(p) && (statSync(p).isDirectory() || /\.(m?[jt]sx?|cjs|mts|py|go|rb)$/.test(p)))
    .map((p) => (statSync(p).isDirectory() ? p : dirname(p)))
}

/** Folders that hold dependencies or build state, not a server's source. Watching them only uses up file handles. */
const NOT_SOURCE = new Set(['node_modules', '__pycache__', 'venv', 'coverage', 'target'])

/**
 * Watch a server's files for changes without descending into dependencies: the folder itself,
 * plus each source subfolder recursively. Some environments (Codex's macOS sandbox) give each
 * watched file its own handle, so watching node_modules runs out of them. A watcher error
 * stops watching (onError) instead of crashing the process.
 */
export function watchSource(path: string, onChange: (file: string) => void, onError: (e: Error) => void): FSWatcher[] {
  const watchers: FSWatcher[] = []
  let failed = false
  const add = (target: string, recursive: boolean, prefix: string) => {
    try {
      const w = watch(target, { recursive }, (_e, file) => file && onChange(prefix + String(file)))
      w.on('error', (e) => {
        if (failed) return
        failed = true
        watchers.forEach((x) => x.close())
        onError(e)
      })
      watchers.push(w)
    } catch {
      /* unwatchable: skip it */
    }
  }
  let dirs: string[] = []
  try {
    if (statSync(path).isDirectory()) dirs = readdirSync(path, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.') && !NOT_SOURCE.has(d.name)).map((d) => d.name)
  } catch {
    return watchers
  }
  add(path, false, '')
  for (const d of dirs) add(join(path, d), true, d + sep)
  return watchers
}

export function describeTarget(t: Target) {
  return t.kind === 'stdio' ? t.command : t.url
}

export class McpConnection extends EventEmitter {
  client?: Client
  surface?: Introspection
  state: ConnectionState
  private watchers: FSWatcher[] = []
  private poll?: NodeJS.Timeout
  private reconnectTimer?: NodeJS.Timeout
  private closingOnPurpose = false
  private attempts = 0

  constructor(
    public target: Target,
    private opts: { demo?: boolean; watch?: string[]; poll?: boolean; clientName?: string; onTraffic?: (e: TrafficEvent) => void; unset?: boolean; name?: string } = {},
  ) {
    super()
    this.state = { status: 'idle', target, label: describeTarget(target), demo: !!opts.demo, stderr: [], generation: 0, ...(opts.unset ? { unset: true } : {}), ...(opts.name ? { name: opts.name } : {}) }
  }

  private setState(patch: Partial<ConnectionState>) {
    this.state = { ...this.state, ...patch }
    this.emit('state', this.state)
  }

  /** Add a line to the server log the UI shows (e.g. output of a dev server the studio started). */
  note(line: string) {
    this.log(line)
  }

  private log(line: string) {
    const stderr = [...this.state.stderr, ...line.split('\n').filter(Boolean)].slice(-200)
    this.setState({ stderr })
  }

  async connect(): Promise<Introspection> {
    if (this.state.unset) throw new Error('No server chosen yet')
    await this.teardown()
    this.setState({ status: 'connecting', error: undefined })
    try {
      const client = new Client({ name: this.opts.clientName ?? 'mcp-dev-studio', version: '0.1.0' })
      const transport = await this.open(client)
      transport.onclose = () => this.onUnexpectedClose()
      this.client = client
      for (const schema of [ToolListChangedNotificationSchema, ResourceListChangedNotificationSchema, PromptListChangedNotificationSchema]) {
        client.setNotificationHandler(schema, () => void this.refresh('notification'))
      }
      this.attempts = 0
      const surface = await this.introspect()
      this.setState({ status: 'connected', connectedAt: new Date().toISOString(), generation: this.state.generation + 1 })
      this.startWatching()
      return surface
    } catch (err) {
      this.setState({ status: 'error', error: errText(err) })
      throw err
    }
  }

  private async open(client: Client): Promise<Transport> {
    const t = this.target
    if (t.kind === 'stdio') {
      const [command, ...args] = splitCommand(t.command)
      if (!command) throw new Error('Empty --stdio command')
      const transport = new StdioClientTransport({
        command,
        args,
        cwd: t.cwd,
        env: { ...(process.env as Record<string, string>), ...t.env },
        stderr: 'pipe',
      })
      transport.stderr?.on('data', (d: Buffer) => this.log(d.toString()))
      await client.connect(transport)
      return transport
    }
    const url = new URL(t.url)
    const requestInit = t.headers ? { headers: t.headers } : undefined
    try {
      const transport = new StreamableHTTPClientTransport(url, { requestInit })
      await client.connect(transport)
      return transport
    } catch (first) {
      this.log(`Streamable HTTP failed (${errText(first)}); trying SSE`)
      const transport = new SSEClientTransport(url, { requestInit })
      await client.connect(transport)
      return transport
    }
  }

  private async introspect(): Promise<Introspection> {
    const c = this.client!
    const caps = c.getServerCapabilities() ?? {}
    const all = async <T>(fetchPage: (cursor?: string) => Promise<{ nextCursor?: string } & Record<string, unknown>>, key: string) => {
      const items: T[] = []
      let cursor: string | undefined
      do {
        const page = await fetchPage(cursor)
        items.push(...((page[key] as T[]) ?? []))
        cursor = page.nextCursor
      } while (cursor)
      return items
    }
    const [tools, resources, resourceTemplates, prompts] = await Promise.all([
      caps.tools ? all<ToolInfo>((cursor) => c.listTools({ cursor }), 'tools') : [],
      caps.resources ? all<Introspection['resources'][number]>((cursor) => c.listResources({ cursor }), 'resources').catch(() => []) : [],
      caps.resources ? all<Introspection['resourceTemplates'][number]>((cursor) => c.listResourceTemplates({ cursor }), 'resourceTemplates').catch(() => []) : [],
      caps.prompts ? all<Introspection['prompts'][number]>((cursor) => c.listPrompts({ cursor }), 'prompts').catch(() => []) : [],
    ])
    const v = c.getServerVersion()
    const body = { tools, resources, resourceTemplates, prompts }
    const surface: Introspection = {
      server: { name: v?.name ?? 'unknown', version: v?.version ?? '?', instructions: c.getInstructions() },
      ...body,
      fetchedAt: new Date().toISOString(),
      hash: createHash('sha1').update(JSON.stringify(body)).digest('hex').slice(0, 12),
    }
    const prev = this.surface
    this.surface = surface
    if (!prev || prev.hash !== surface.hash) this.emit('surface', surface, prev ? diffSurface(prev, surface) : undefined)
    return surface
  }

  /** Re-read lists without restarting the server. */
  async refresh(_why = 'manual') {
    if (!this.client || this.state.status !== 'connected') return this.surface
    try {
      return await this.introspect()
    } catch (err) {
      this.log(`refresh failed: ${errText(err)}`)
      return this.surface
    }
  }

  /** Restart the process / re-open the session, then re-introspect. */
  async reconnect() {
    return this.connect()
  }

  private startWatching() {
    const paths = this.opts.watch ?? watchPathsFor(this.target)
    let timer: NodeJS.Timeout | undefined
    for (const p of [...new Set(paths)]) {
      const onChange = (file: string) => {
        if (/node_modules|\.git\/|\.mcp-dev-studio/.test(file)) return
        clearTimeout(timer)
        timer = setTimeout(() => {
          this.log(`change detected in ${file}; restarting server`)
          this.emit('hot-reload', file)
          void this.reconnect().catch(() => {})
        }, 350)
      }
      const onError = (e: Error) => this.log(`stopped watching ${p} for changes (${(e as NodeJS.ErrnoException).code ?? e.message}); restart the server yourself after editing it`)
      this.watchers.push(...watchSource(p, onChange, onError))
    }
    if (this.target.kind === 'http' && this.opts.poll !== false) this.poll = setInterval(() => void this.refresh('poll'), 4000)
  }

  private onUnexpectedClose() {
    if (this.closingOnPurpose) return
    this.setState({ status: 'error', error: 'Server connection closed' })
    const delay = Math.min(10_000, 500 * 2 ** this.attempts++)
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = setTimeout(() => void this.connect().catch(() => {}), delay)
  }

  private async teardown() {
    this.watchers.forEach((w) => w.close())
    this.watchers = []
    clearInterval(this.poll)
    clearTimeout(this.reconnectTimer)
    if (this.client) {
      this.closingOnPurpose = true
      await this.client.close().catch(() => {})
      this.closingOnPurpose = false
      this.client = undefined
    }
  }

  async close() {
    await this.teardown()
    this.setState({ status: 'idle' })
  }

  async callTool(name: string, args: Record<string, unknown>, meta: { source: TrafficEvent['source']; sessionId: string }): Promise<ToolCallOutcome> {
    if (!this.client) throw new Error('Not connected')
    const started = performance.now()
    let result: CallToolResult
    try {
      result = (await this.client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 })) as CallToolResult
    } catch (err) {
      result = { isError: true, content: [{ type: 'text', text: `MCP error: ${errText(err)}` }] }
    }
    const durationMs = Math.round(performance.now() - started)
    const text = resultText(result)
    const ui = await this.uiFor(name, result)
    const resultTokens = estimateTokens(text, looksJson(text) ? 'json' : 'prose')
    const isError = !!result.isError
    this.opts.onTraffic?.({
      ts: new Date().toISOString(),
      source: meta.source,
      sessionId: meta.sessionId,
      client: 'mcp-dev-studio',
      tool: name,
      args,
      durationMs,
      isError,
      errorText: isError ? text.slice(0, 300) : undefined,
      resultChars: text.length,
      resultTokens,
      sample: isError ? undefined : text,
    })
    return { result, durationMs, text, isError, ui, resultTokens }
  }

  /** HTML for an MCP App: embedded in the result, or named by the tool's _meta. */
  private async uiFor(name: string, result: CallToolResult) {
    for (const block of result.content ?? []) {
      if (block.type === 'resource' && 'text' in block.resource && /text\/html/.test(block.resource.mimeType ?? '')) {
        return { uri: block.resource.uri, html: block.resource.text as string }
      }
    }
    const tool = this.surface?.tools.find((t) => t.name === name)
    const meta = tool?._meta as Record<string, unknown> | undefined
    const uri = (meta?.ui as { resourceUri?: string } | undefined)?.resourceUri ?? (meta?.['ui/resourceUri'] as string | undefined)
    if (uri && this.client && !result.isError) {
      try {
        const res = await this.client.readResource({ uri })
        const c = res.contents.find((x) => 'text' in x)
        if (c && 'text' in c) return { uri, html: c.text as string }
      } catch {
        /* resource unreadable: no preview */
      }
    }
    return undefined
  }

  async readResource(uri: string) {
    if (!this.client) throw new Error('Not connected')
    return this.client.readResource({ uri })
  }
}

export function resultText(result: CallToolResult): string {
  const parts: string[] = []
  for (const b of result.content ?? []) {
    if (b.type === 'text') parts.push(b.text)
    else if (b.type === 'resource') parts.push('text' in b.resource && !/text\/html/.test(b.resource.mimeType ?? '') ? String(b.resource.text) : `[resource ${b.resource.uri} (${b.resource.mimeType ?? 'unknown'}) shown to the user]`)
    else if (b.type === 'image') parts.push(`[image ${b.mimeType}]`)
    else if (b.type === 'resource_link') parts.push(`[resource link ${b.uri}]`)
    else parts.push(`[${b.type}]`)
  }
  if (!parts.length && result.structuredContent) parts.push(JSON.stringify(result.structuredContent))
  return parts.join('\n')
}

const looksJson = (s: string) => /^\s*[[{]/.test(s)

export function diffSurface(a: Introspection, b: Introspection): SurfaceDiff {
  const am = new Map(a.tools.map((t) => [t.name, JSON.stringify(t)]))
  const bm = new Map(b.tools.map((t) => [t.name, JSON.stringify(t)]))
  return {
    added: [...bm.keys()].filter((k) => !am.has(k)),
    removed: [...am.keys()].filter((k) => !bm.has(k)),
    changed: [...bm.keys()].filter((k) => am.has(k) && am.get(k) !== bm.get(k)),
  }
}

export function errText(e: unknown) {
  return e instanceof Error ? e.message : String(e)
}
