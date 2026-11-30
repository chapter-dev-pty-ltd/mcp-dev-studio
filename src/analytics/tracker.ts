// Pairs tools/call requests with their responses on a JSON-RPC stream and
// turns each pair into a TrafficEvent. Used by `studio proxy`.

import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import type { TrafficEvent } from '../types.js'
import { estimateTokens } from '../analysis/estimate.js'

export type Msg = JSONRPCMessage & { id?: string | number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message: string } }

export class CallTracker {
  private pending = new Map<string | number, { tool: string; args: unknown; t0: number }>()
  client?: string
  constructor(
    private sessionId: string,
    private source: TrafficEvent['source'],
    private sink: (e: TrafficEvent) => void,
    /** Keep the response text (local proxies only), so test forms can pre-fill real values. */
    private samples = false,
    client?: string,
  ) {
    this.client = client
  }

  /** A message from the client to the server. */
  request(m: Msg) {
    if (m.method === 'initialize') {
      const info = (m.params?.clientInfo ?? {}) as { name?: string; version?: string }
      if (info.name) this.client = info.name
    }
    if (m.method === 'tools/call' && m.id !== undefined) {
      this.pending.set(m.id, { tool: String(m.params?.name ?? '?'), args: m.params?.arguments, t0: performance.now() })
    }
  }

  /** A message from the server to the client. */
  response(m: Msg) {
    if (m.id === undefined || m.method) return
    const p = this.pending.get(m.id)
    if (!p) return
    this.pending.delete(m.id)
    const content = (m.result?.content ?? []) as { type: string; text?: string; resource?: { text?: string } }[]
    const text = m.error ? m.error.message : content.map((c) => c.text ?? c.resource?.text ?? '').join('\n')
    const isError = !!m.error || !!m.result?.isError
    this.sink({
      ts: new Date().toISOString(),
      source: this.source,
      sessionId: this.sessionId,
      client: this.client,
      tool: p.tool,
      args: p.args,
      durationMs: Math.round(performance.now() - p.t0),
      isError,
      errorText: isError ? text.slice(0, 300) : undefined,
      resultChars: text.length,
      resultTokens: estimateTokens(text, /^\s*[[{]/.test(text) ? 'json' : 'prose'),
      ...(this.samples && !isError ? { sample: text.slice(0, 12_000) } : {}),
    })
  }
}
