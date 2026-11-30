// Record real usage by sitting on the JSON-RPC stream.
//
// `recordingPipe` joins a downstream transport (the agent client: Claude Code,
// Cursor, …) to an upstream one (the real server) and forwards every message
// untouched, pairing tools/call requests with their responses to emit
// TrafficEvents. It powers `studio proxy`.

import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import type { Overrides, TrafficEvent } from '../types.js'
import { CallTracker, type Msg } from './tracker.js'

export interface PipeOptions {
  source?: TrafficEvent['source']
  sessionId?: string
  /** Rewrite what the client sees: description overrides and hidden tools. */
  overrides?: Overrides
  /** Attach response text to events (see CallTracker). */
  samples?: boolean
}

export async function recordingPipe(downstream: Transport, upstream: Transport, sink: (e: TrafficEvent) => void, opts: PipeOptions = {}) {
  const tracker = new CallTracker(opts.sessionId ?? randomUUID(), opts.source ?? 'proxy', sink, opts.samples)
  const overrides = opts.overrides ?? {}
  const listIds = new Set<string | number>()
  downstream.onmessage = (m) => {
    const msg = m as Msg
    if (msg.method === 'tools/list' && msg.id !== undefined) listIds.add(msg.id)
    // A hidden tool doesn't exist as far as the client is concerned.
    if (msg.method === 'tools/call' && msg.id !== undefined && overrides[String(msg.params?.name)]?.hidden) {
      void downstream.send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `Unknown tool: ${String(msg.params?.name)}` } } as JSONRPCMessage)
      return
    }
    tracker.request(msg)
    void upstream.send(m)
  }
  upstream.onmessage = (m) => {
    const msg = m as Msg
    if (msg.id !== undefined && listIds.has(msg.id) && Array.isArray(msg.result?.tools)) {
      listIds.delete(msg.id)
      msg.result!.tools = applyOverrides(msg.result!.tools as { name: string; description?: string }[], overrides)
    }
    tracker.response(msg)
    void downstream.send(msg)
  }
  // Close the other side once; the two transports otherwise close each other forever.
  let closing = false
  const closeBoth = () => {
    if (closing) return
    closing = true
    void upstream.close()
    void downstream.close()
  }
  downstream.onclose = closeBoth
  upstream.onclose = closeBoth
  downstream.onerror = upstream.onerror = (e) => process.stderr.write(`[mcp-dev-studio proxy] ${e.message}\n`)
  await upstream.start()
  await downstream.start()
  return tracker
}

export function applyOverrides<T extends { name: string; description?: string }>(tools: T[], overrides: Overrides): T[] {
  return tools.filter((t) => !overrides[t.name]?.hidden).map((t) => (overrides[t.name]?.description !== undefined ? { ...t, description: overrides[t.name]!.description } : t))
}

/** NDJSON file sink (same layout as .mcp-dev-studio/traffic). */
export function fileSink(dir: string) {
  mkdirSync(dir, { recursive: true })
  return (e: TrafficEvent) => appendFileSync(join(dir, `${e.ts.slice(0, 10)}.ndjson`), JSON.stringify(e) + '\n')
}

/** HTTP sink: batches events to a running studio's /api/ingest. */
export function httpSink(endpoint: string) {
  let queue: TrafficEvent[] = []
  let timer: NodeJS.Timeout | undefined
  const flush = () => {
    const batch = queue
    queue = []
    timer = undefined
    void fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(batch) }).catch(() => {})
  }
  return (e: TrafficEvent) => {
    queue.push(e)
    timer ??= setTimeout(flush, 1000)
  }
}
