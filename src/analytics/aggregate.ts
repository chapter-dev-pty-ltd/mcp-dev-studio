// Usage analytics over recorded tools/call traffic: how agents actually use
// the surface, set against what each tool costs to carry in context.

import type { Introspection, Overrides, TrafficEvent } from '../types.js'
import { estimateToolCost } from '../analysis/tokens.js'

export interface ToolUsage {
  tool: string
  calls: number
  sessions: number
  errors: number
  errorRate: number
  p50: number
  p95: number
  avgResultTokens: number
  retryAfterError: number // share of errors followed by the same tool
  contextTokens: number // upfront schema cost (est.)
  share: number // of all calls
  inSurface: boolean
}

export interface Analytics {
  range: { from: string; to: string; days: number }
  totals: { calls: number; sessions: number; errors: number; clients: number; avgCallsPerSession: number; resultTokens: number }
  daily: { day: string; calls: number; errors: number; sessions: number }[]
  tools: ToolUsage[]
  unused: { tool: string; contextTokens: number }[]
  clients: { client: string; calls: number; sessions: number; errorRate: number }[]
  transitions: { from: string; to: string; count: number }[]
  openers: { tool: string; count: number }[]
  endings: { tool: string; count: number; afterError: number }[]
  /** Sessions with ≥2 calls whose last call is this tool: "navigated here, then stopped". */
  sessionsEndingOn: { tool: string; afterNavigating: number }[]
  sessions: { id: string; client?: string; source: string; start: string; calls: { tool: string; isError: boolean; durationMs: number }[] }[]
  sources: Record<string, number>
}

const pct = (xs: number[], p: number) => {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!
}

export function aggregate(events: TrafficEvent[], surface?: Introspection, overrides: Overrides = {}, days = 14): Analytics {
  const sorted = [...events].sort((a, b) => a.ts.localeCompare(b.ts))
  const bySession = new Map<string, TrafficEvent[]>()
  for (const e of sorted) bySession.set(e.sessionId, [...(bySession.get(e.sessionId) ?? []), e])
  const byTool = new Map<string, TrafficEvent[]>()
  for (const e of sorted) byTool.set(e.tool, [...(byTool.get(e.tool) ?? []), e])
  const cost = new Map((surface?.tools ?? []).map((t) => [t.name, estimateToolCost(t, overrides).total]))

  const retries = new Map<string, number>()
  const transitions = new Map<string, number>()
  const openers = new Map<string, number>()
  const endings = new Map<string, { count: number; afterError: number }>()
  const navigatedEnd = new Map<string, number>()
  for (const calls of bySession.values()) {
    openers.set(calls[0]!.tool, (openers.get(calls[0]!.tool) ?? 0) + 1)
    const last = calls[calls.length - 1]!
    const end = endings.get(last.tool) ?? { count: 0, afterError: 0 }
    end.count++
    if (last.isError) end.afterError++
    endings.set(last.tool, end)
    if (calls.length >= 2 && !last.isError && calls[calls.length - 2]!.tool !== last.tool) navigatedEnd.set(last.tool, (navigatedEnd.get(last.tool) ?? 0) + 1)
    for (let i = 1; i < calls.length; i++) {
      const a = calls[i - 1]!, b = calls[i]!
      const k = `${a.tool}\u0000${b.tool}`
      transitions.set(k, (transitions.get(k) ?? 0) + 1)
      if (a.isError && a.tool === b.tool) retries.set(a.tool, (retries.get(a.tool) ?? 0) + 1)
    }
  }

  const total = sorted.length
  const tools: ToolUsage[] = [...byTool.entries()].map(([tool, es]) => {
    const errors = es.filter((e) => e.isError).length
    const lat = es.map((e) => e.durationMs)
    return {
      tool,
      calls: es.length,
      sessions: new Set(es.map((e) => e.sessionId)).size,
      errors,
      errorRate: errors / es.length,
      p50: pct(lat, 50),
      p95: pct(lat, 95),
      avgResultTokens: Math.round(es.reduce((s, e) => s + e.resultTokens, 0) / es.length),
      retryAfterError: errors ? (retries.get(tool) ?? 0) / errors : 0,
      contextTokens: cost.get(tool) ?? 0,
      share: total ? es.length / total : 0,
      inSurface: cost.has(tool),
    }
  })
  tools.sort((a, b) => b.calls - a.calls)

  const dayMap = new Map<string, { calls: number; errors: number; sessions: Set<string> }>()
  const end = new Date()
  for (let i = days - 1; i >= 0; i--) dayMap.set(new Date(end.getTime() - i * 86400_000).toISOString().slice(0, 10), { calls: 0, errors: 0, sessions: new Set() })
  for (const e of sorted) {
    const d = dayMap.get(e.ts.slice(0, 10))
    if (!d) continue
    d.calls++
    if (e.isError) d.errors++
    d.sessions.add(e.sessionId)
  }

  const clientMap = new Map<string, TrafficEvent[]>()
  for (const e of sorted) clientMap.set(e.client ?? 'unknown', [...(clientMap.get(e.client ?? 'unknown') ?? []), e])
  const sources: Record<string, number> = {}
  for (const e of sorted) sources[e.source] = (sources[e.source] ?? 0) + 1

  return {
    range: { from: sorted[0]?.ts ?? '', to: sorted[sorted.length - 1]?.ts ?? '', days },
    totals: {
      calls: total,
      sessions: bySession.size,
      errors: sorted.filter((e) => e.isError).length,
      clients: clientMap.size,
      avgCallsPerSession: bySession.size ? total / bySession.size : 0,
      resultTokens: sorted.reduce((s, e) => s + e.resultTokens, 0),
    },
    daily: [...dayMap.entries()].map(([day, d]) => ({ day, calls: d.calls, errors: d.errors, sessions: d.sessions.size })),
    tools,
    unused: (surface?.tools ?? []).filter((t) => !byTool.has(t.name) && !overrides[t.name]?.hidden).map((t) => ({ tool: t.name, contextTokens: cost.get(t.name) ?? 0 })),
    clients: [...clientMap.entries()].map(([client, es]) => ({ client, calls: es.length, sessions: new Set(es.map((e) => e.sessionId)).size, errorRate: es.filter((e) => e.isError).length / es.length })).sort((a, b) => b.calls - a.calls),
    transitions: [...transitions.entries()].map(([k, count]) => ({ from: k.split('\u0000')[0]!, to: k.split('\u0000')[1]!, count })).sort((a, b) => b.count - a.count).slice(0, 40),
    openers: [...openers.entries()].map(([tool, count]) => ({ tool, count })).sort((a, b) => b.count - a.count),
    sessionsEndingOn: [...navigatedEnd.entries()].map(([tool, afterNavigating]) => ({ tool, afterNavigating })),
    endings: [...endings.entries()].map(([tool, v]) => ({ tool, ...v })).sort((a, b) => b.count - a.count),
    sessions: [...bySession.entries()]
      .map(([id, es]) => ({ id, client: es[0]!.client, source: es[0]!.source, start: es[0]!.ts, calls: es.map((e) => ({ tool: e.tool, isError: e.isError, durationMs: e.durationMs })) }))
      .sort((a, b) => b.start.localeCompare(a.start))
      .slice(0, 60),
    sources,
  }
}
