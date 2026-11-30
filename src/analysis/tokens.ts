// Token accounting.
//
// Offline we estimate (no tokenizer for current Claude models ships locally):
// prose runs ~3.6 chars/token, JSON/schema text ~2.9 chars/token on the
// current Claude tokenizer, plus a fixed per-tool framing cost. When an
// Anthropic key is present, `exactToolTokens` replaces the estimate with real
// counts from the count_tokens endpoint (free, not billed), one request per
// tool plus a no-tools baseline, so every number in the heatmap is measured.

import Anthropic from '@anthropic-ai/sdk'
import type { ToolInfo, Overrides } from '../types.js'

const PER_TOOL_FRAMING = 14

import { estimateTokens } from './estimate.js'
export { estimateTokens }

export interface ToolCost {
  name: string
  description: number
  schema: number
  total: number
  exact: boolean
}

export function toolForModel(t: ToolInfo, overrides: Overrides = {}) {
  return {
    name: t.name,
    description: overrides[t.name]?.description ?? t.description ?? '',
    input_schema: t.inputSchema,
  }
}

export function estimateToolCost(t: ToolInfo, overrides: Overrides = {}): ToolCost {
  const m = toolForModel(t, overrides)
  const description = estimateTokens(m.description)
  const schema = estimateTokens(JSON.stringify(m.input_schema), 'json') + estimateTokens(m.name, 'json')
  return { name: t.name, description, schema, total: description + schema + PER_TOOL_FRAMING, exact: false }
}

const exactCache = new Map<string, number>()

/** Real per-tool token cost from the count_tokens endpoint. */
export async function exactToolTokens(apiKey: string, model: string, tools: ToolInfo[], overrides: Overrides = {}) {
  const client = new Anthropic({ apiKey })
  const messages: Anthropic.MessageParam[] = [{ role: 'user', content: 'hi' }]
  const count = async (ts: ToolInfo[]) => {
    const key = model + JSON.stringify(ts.map((t) => toolForModel(t, overrides)))
    const hit = exactCache.get(key)
    if (hit !== undefined) return hit
    const res = await client.messages.countTokens({
      model,
      messages,
      ...(ts.length ? { tools: ts.map((t) => sanitizeForAnthropic(toolForModel(t, overrides))) } : {}),
    })
    exactCache.set(key, res.input_tokens)
    return res.input_tokens
  }
  const baseline = await count([])
  const all = tools.length ? await count(tools) : baseline
  const perTool = await Promise.all(tools.map(async (t) => ({ name: t.name, tokens: (await count([t])) - baseline })))
  // The first tool also pays the one-off tool-use preamble; isolate it.
  const sumSingles = perTool.reduce((s, p) => s + p.tokens, 0)
  const preamble = Math.max(0, Math.round((sumSingles - (all - baseline)) / Math.max(1, tools.length - 1)))
  return {
    baseline,
    total: all - baseline,
    preamble,
    perTool: Object.fromEntries(perTool.map((p) => [p.name, Math.max(0, p.tokens - preamble)])),
  }
}

const NAME_RE = /^[a-zA-Z0-9_-]{1,128}$/
export function safeToolName(name: string) {
  return NAME_RE.test(name) ? name : name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128)
}

export function sanitizeForAnthropic(t: { name: string; description: string; input_schema: unknown }): Anthropic.Tool {
  const schema = (t.input_schema && typeof t.input_schema === 'object' ? t.input_schema : {}) as Record<string, unknown>
  return {
    name: safeToolName(t.name),
    description: t.description,
    input_schema: { ...schema, type: 'object' } as Anthropic.Tool.InputSchema,
  }
}
