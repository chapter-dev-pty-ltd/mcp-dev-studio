// Model providers behind one small interface, so the runner, judge and skill
// generator don't care whether a run is on Claude or OpenAI.
//
// Transcripts are kept provider-neutral, except that Anthropic assistant turns
// also keep their raw content blocks: they are replayed verbatim on the next
// request, which preserves thinking blocks (required on current Claude models).

import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'
import { safeToolName } from '../analysis/tokens.js'

export interface ToolCall {
  id: string
  name: string
  args: Record<string, unknown>
}
export type Turn =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; calls: ToolCall[]; raw?: unknown; provider: string }
  | { role: 'tool'; results: { id: string; name: string; text: string; isError: boolean }[] }

export interface ModelTool {
  name: string
  description: string
  input_schema: Record<string, unknown>
}

export interface Usage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}
export interface ModelReply {
  text: string
  calls: ToolCall[]
  usage: Usage
  stopReason: string
  raw: unknown
  model: string
}

export interface Provider {
  id: 'anthropic' | 'openai'
  chat(req: { model: string; system: string; turns: Turn[]; tools: ModelTool[]; effort?: string; maxTokens?: number }): Promise<ModelReply>
  /** Single-shot structured JSON, used by the judge and the skill generator. */
  json<T>(req: { model: string; system: string; prompt: string; schema: Record<string, unknown>; maxTokens?: number }): Promise<T>
  text(req: { model: string; system: string; prompt: string; maxTokens?: number }): Promise<string>
}

// Models that accept server-side refusal fallbacks (beta). Others get a plain request.
const FALLBACK_MODELS = /^claude-(opus-5|opus-5-5|fable-5|fable-5-1|fable-5-2|sonnet-5-5)$/

export function anthropicProvider(apiKey: string): Provider {
  const client = new Anthropic({ apiKey, maxRetries: 3 })
  const nameMap = new Map<string, string>()

  const toMessages = (turns: Turn[]): Anthropic.Beta.BetaMessageParam[] => {
    const out: Anthropic.Beta.BetaMessageParam[] = []
    const push = (role: 'user' | 'assistant', content: Anthropic.Beta.BetaContentBlockParam[]) => {
      const last = out[out.length - 1]
      if (last && last.role === role && Array.isArray(last.content)) last.content.push(...content)
      else out.push({ role, content })
    }
    for (const t of turns) {
      if (t.role === 'user') push('user', [{ type: 'text', text: t.text }])
      else if (t.role === 'assistant') {
        if (t.provider === 'anthropic' && Array.isArray(t.raw)) push('assistant', t.raw as Anthropic.Beta.BetaContentBlockParam[])
        else
          push('assistant', [
            ...(t.text ? [{ type: 'text' as const, text: t.text }] : []),
            ...t.calls.map((c) => ({ type: 'tool_use' as const, id: c.id, name: safeToolName(c.name), input: c.args })),
          ])
      } else
        push(
          'user',
          t.results.map((r) => ({ type: 'tool_result' as const, tool_use_id: r.id, content: r.text || '(empty result)', is_error: r.isError || undefined })),
        )
    }
    return out
  }

  const create = (params: Anthropic.Beta.MessageCreateParamsNonStreaming) => {
    const fallback = FALLBACK_MODELS.test(params.model)
    return client.beta.messages.create({
      ...params,
      ...(fallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
    })
  }

  return {
    id: 'anthropic',
    async chat({ model, system, turns, tools, effort, maxTokens }) {
      for (const t of tools) nameMap.set(safeToolName(t.name), t.name)
      const res = await create({
        model,
        max_tokens: maxTokens ?? 16000,
        system,
        messages: toMessages(turns),
        tools: tools.map((t) => ({ name: safeToolName(t.name), description: t.description, input_schema: { ...t.input_schema, type: 'object' } as Anthropic.Beta.BetaTool.InputSchema })),
        ...(effort ? { output_config: { effort: effort as Anthropic.Beta.BetaOutputConfig['effort'] } } : {}),
      })
      const text = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n')
      const calls = res.content.flatMap((b) => (b.type === 'tool_use' ? [{ id: b.id, name: nameMap.get(b.name) ?? b.name, args: (b.input ?? {}) as Record<string, unknown> }] : []))
      return {
        text,
        calls,
        usage: { input: res.usage.input_tokens, output: res.usage.output_tokens, cacheRead: res.usage.cache_read_input_tokens ?? 0, cacheWrite: res.usage.cache_creation_input_tokens ?? 0 },
        stopReason: res.stop_reason ?? 'unknown',
        raw: res.content,
        model: res.model,
      }
    },
    async json<T>({ model, system, prompt, schema, maxTokens }: { model: string; system: string; prompt: string; schema: Record<string, unknown>; maxTokens?: number }) {
      const res = await create({
        model,
        max_tokens: maxTokens ?? 4000,
        system,
        messages: [{ role: 'user', content: prompt }],
        output_config: { effort: 'low', format: { type: 'json_schema', schema } },
      })
      if (res.stop_reason === 'refusal') throw new Error('Model refused the request')
      const text = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('')
      return JSON.parse(text) as T
    },
    async text({ model, system, prompt, maxTokens }) {
      const res = await create({ model, max_tokens: maxTokens ?? 8000, system, messages: [{ role: 'user', content: prompt }] })
      if (res.stop_reason === 'refusal') throw new Error('Model refused the request')
      return res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n')
    },
  }
}

export function openaiProvider(apiKey: string): Provider {
  const client = new OpenAI({ apiKey })
  const nameMap = new Map<string, string>()
  const fn = (n: string) => safeToolName(n).slice(0, 64)

  const toMessages = (system: string, turns: Turn[]): OpenAI.Chat.ChatCompletionMessageParam[] => {
    const out: OpenAI.Chat.ChatCompletionMessageParam[] = [{ role: 'system', content: system }]
    for (const t of turns) {
      if (t.role === 'user') out.push({ role: 'user', content: t.text })
      else if (t.role === 'assistant')
        out.push({
          role: 'assistant',
          content: t.text || null,
          ...(t.calls.length ? { tool_calls: t.calls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: fn(c.name), arguments: JSON.stringify(c.args) } })) } : {}),
        })
      else for (const r of t.results) out.push({ role: 'tool', tool_call_id: r.id, content: (r.isError ? 'ERROR: ' : '') + (r.text || '(empty result)') })
    }
    return out
  }

  return {
    id: 'openai',
    async chat({ model, system, turns, tools, effort }) {
      for (const t of tools) nameMap.set(fn(t.name), t.name)
      const res = await client.chat.completions.create({
        model,
        messages: toMessages(system, turns),
        ...(tools.length ? { tools: tools.map((t) => ({ type: 'function' as const, function: { name: fn(t.name), description: t.description, parameters: t.input_schema } })) } : {}),
        ...(effort && /^(o\d|gpt-5)/.test(model) ? { reasoning_effort: (effort === 'xhigh' || effort === 'max' ? 'high' : effort) as 'low' | 'medium' | 'high' } : {}),
      })
      const choice = res.choices[0]!
      const calls = (choice.message.tool_calls ?? []).flatMap((c) =>
        c.type === 'function' ? [{ id: c.id, name: nameMap.get(c.function.name) ?? c.function.name, args: safeJson(c.function.arguments) }] : [],
      )
      return {
        text: choice.message.content ?? '',
        calls,
        usage: { input: res.usage?.prompt_tokens ?? 0, output: res.usage?.completion_tokens ?? 0, cacheRead: res.usage?.prompt_tokens_details?.cached_tokens ?? 0, cacheWrite: 0 },
        stopReason: choice.finish_reason === 'tool_calls' ? 'tool_use' : choice.finish_reason === 'stop' ? 'end_turn' : choice.finish_reason,
        raw: choice.message,
        model: res.model,
      }
    },
    async json<T>({ model, system, prompt, schema }: { model: string; system: string; prompt: string; schema: Record<string, unknown> }) {
      const res = await client.chat.completions.create({
        model,
        messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
        response_format: { type: 'json_schema', json_schema: { name: 'result', schema, strict: true } },
      })
      return JSON.parse(res.choices[0]!.message.content ?? '{}') as T
    },
    async text({ model, system, prompt }) {
      const res = await client.chat.completions.create({ model, messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }] })
      return res.choices[0]!.message.content ?? ''
    },
  }
}

function safeJson(s: string): Record<string, unknown> {
  try {
    const v = JSON.parse(s || '{}')
    return v && typeof v === 'object' ? v : {}
  } catch {
    return { _unparseable: s }
  }
}

export function providerFor(id: 'anthropic' | 'openai', apiKey: string): Provider {
  return id === 'anthropic' ? anthropicProvider(apiKey) : openaiProvider(apiKey)
}
