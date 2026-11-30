// "Fill with AI": a model writes realistic test arguments for one tool.
// It may invent free fields (titles, prompts, limits), but a reference must be
// a value the server actually returned; anything else is dropped, not trusted.

import type { ToolInfo } from '../types.js'
import type { Prefill, Sample } from '../analysis/prefill.js'
import { anthropicProvider } from './providers.js'
import { askAgent } from '../hosts/index.js'

const SCHEMA = {
  type: 'object',
  properties: {
    args_json: { type: 'string', description: 'The arguments, as a JSON object.' },
    notes: { type: 'string', description: 'At most 12 words: what this call will test.' },
  },
  required: ['args_json', 'notes'],
  additionalProperties: false,
}

const SYSTEM = `You write arguments for testing one tool of an MCP server by hand. Reply with JSON only.
Rules:
- A field marked "reference" points at something that must already exist. Use only a value from its known values or from the server responses shown. If nothing fits, leave the field out. Never invent an id, name or path for a reference.
- Other fields are yours to invent. Make them realistic and specific to this product, the way a real user would write them, not "test" or "foo".
- Fill every required field you can. Include an optional field only when it makes the test more realistic.`

export async function fillWithModel(tool: ToolInfo, plan: Prefill, samples: Sample[], intent: string | undefined, opts: { key?: string }) {
  const props = tool.inputSchema?.properties ?? {}
  const refs = Object.entries(plan.fields).filter(([, f]) => f.kind === 'ref')
  const sources = new Set(refs.flatMap(([, f]) => [f.lookup?.tool, ...f.candidates.map((c) => c.from.replace(/^used in /, ''))]).filter(Boolean) as string[])
  const relevant = samples.filter((s) => sources.has(s.tool) || s.tool === tool.name).slice(0, 8)

  const prompt = [
    `Tool: ${tool.name}`,
    tool.description ? `Description: ${tool.description}` : '',
    `Input schema:\n${JSON.stringify(tool.inputSchema).slice(0, 24000)}`,
    refs.length
      ? `Reference fields and their known values:\n${refs.map(([k, f]) => `- ${k}: ${f.candidates.length ? f.candidates.slice(0, 12).map((c) => `${JSON.stringify(c.value)}${c.label ? ` (${c.label})` : ''}`).join(', ') : 'none known'}`).join('\n')}`
      : 'No reference fields.',
    plan.lastCall ? `The last call that worked used: ${JSON.stringify(plan.lastCall.args).slice(0, 1500)}` : '',
    relevant.length ? `Recent server responses:\n${relevant.map((s) => `[${s.tool} ${JSON.stringify(s.args ?? {})}]\n${s.text.slice(0, 1800)}`).join('\n\n')}` : '',
    intent ? `What the developer wants to test: ${intent}` : '',
  ]
    .filter(Boolean)
    .join('\n\n')

  let out: { args_json: string; notes: string }
  if (opts.key) {
    out = await anthropicProvider(opts.key).json({ model: 'claude-haiku-5-5', system: SYSTEM, prompt, schema: SCHEMA, maxTokens: 2000 })
  } else {
    const r = await askAgent(prompt, { system: SYSTEM, small: true, jsonSchema: SCHEMA })
    out = (r.structured as typeof out) ?? JSON.parse(/\{[\s\S]*\}/.exec(r.result)?.[0] ?? '{}')
  }

  let args: Record<string, unknown> = {}
  try {
    args = JSON.parse(out.args_json ?? '{}') as Record<string, unknown>
  } catch {
    throw new Error('The model returned arguments that were not valid JSON')
  }
  // Keep only known fields, and only references we can trace to real data.
  const seen = (v: unknown) => {
    const s = String(v)
    return refs.some(([, f]) => f.candidates.some((c) => c.value === s)) || samples.some((x) => x.text.includes(s))
  }
  const dropped: string[] = []
  for (const k of Object.keys(args)) {
    if (!(k in props)) delete args[k]
    else if (plan.fields[k]?.kind === 'ref' && !(Array.isArray(args[k]) ? (args[k] as unknown[]).every(seen) : seen(args[k]))) {
      dropped.push(k)
      delete args[k]
    }
  }
  return { args, notes: out.notes ?? '', dropped }
}
