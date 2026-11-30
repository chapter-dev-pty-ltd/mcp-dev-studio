// First things to ask an agent in the Playground, for whatever server is connected.
//
// Instant: phrased from the product map ("What invoices do I have?").
// Better: one small model call that sees the tools and a few real responses,
// so prompts can name real records. Cached per set of tool names.

import { createHash } from 'node:crypto'
import type { Introspection } from '../types.js'
import type { ProductMap } from '../analysis/surface.js'
import type { Sample } from '../analysis/prefill.js'
import { anthropicProvider } from './providers.js'
import { askAgent } from '../hosts/index.js'

export const DEMO_STARTERS = ['Bill Grace Hopper $1,200 for a workshop and send it', 'What’s Alan Turing’s balance?', 'Cancel Ada Lovelace’s subscription', 'Put Alan on the monthly Growth plan']

export const startersKey = (s: Introspection) => createHash('sha1').update(s.tools.map((t) => t.name).sort().join(',')).digest('hex').slice(0, 12)

const human = (e: string) => e.replace(/[_-]+/g, ' ')
const plural = (e: string) => (/(media|data|info|ia)$/.test(e) ? e : /(s|x|ch|sh)$/.test(e) ? `${e}es` : /[^aeiou]y$/.test(e) ? `${e.slice(0, -1)}ies` : `${e}s`)

export function templateStarters(map: ProductMap): string[] {
  const out: string[] = []
  const real = map.entities.filter((e) => e.entity !== 'general')
  for (const e of real) if (e.tools.list && out.length < 2) out.push(`What ${human(plural(e.entity))} do I have?`)
  for (const e of real) if (e.tools.create && out.length < 3) out.push(`Create a new ${human(e.entity)}`)
  for (const e of real) if ((e.tools.update || e.tools.act) && out.length < 4) out.push(`Update one of my ${human(plural(e.entity))}`)
  return out
}

const SCHEMA = {
  type: 'object',
  properties: { prompts: { type: 'array', items: { type: 'string' }, description: '4 user requests, each under 12 words' } },
  required: ['prompts'],
  additionalProperties: false,
}

export async function writeStarters(surface: Introspection, samples: Sample[], key?: string): Promise<string[]> {
  const tools = surface.tools.map((t) => `- ${t.name}: ${(t.description ?? '').replace(/\s+/g, ' ').slice(0, 160)}`).join('\n').slice(0, 8000)
  const seen = samples.slice(0, 4).map((s) => `[${s.tool}]\n${s.text.slice(0, 700)}`).join('\n\n')
  const prompt = `An MCP server called "${surface.server.name}" has these tools:\n${tools}\n\n${seen ? `Some real responses from it:\n${seen}\n\n` : ''}Write 4 short requests a real user of this product would type to an AI agent that has this server connected. Phrase them like a user, not a developer: no tool names, no ids. Mix: one simple lookup, one that takes two or three steps, one that changes something, and one a user would plausibly ask that this server might not handle well. Use real names from the responses when there are some. Each under 12 words.`
  const system = 'You write realistic test prompts for agent products. Reply with JSON only.'
  let out: { prompts?: string[] }
  if (key) out = await anthropicProvider(key).json({ model: 'claude-haiku-5-5', system, prompt, schema: SCHEMA, maxTokens: 600 })
  else {
    const r = await askAgent(prompt, { system, small: true, jsonSchema: SCHEMA })
    out = (r.structured as typeof out) ?? JSON.parse(/\{[\s\S]*\}/.exec(r.result)?.[0] ?? '{}')
  }
  return (out.prompts ?? []).map((p) => String(p).trim()).filter(Boolean).slice(0, 4)
}
