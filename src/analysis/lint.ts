// Static lint for a tool surface: collisions, missing docs, vague error
// contracts, bloat, unsafe annotations. Each issue names the tools involved,
// explains why an agent would trip on it, and says how to fix it.

import type { Introspection, JsonSchema, Overrides, ToolInfo, TrafficEvent } from '../types.js'
import { classify, singular, words } from './surface.js'
import { estimateToolCost } from './tokens.js'

export interface LintIssue {
  id: string
  severity: 'error' | 'warn' | 'info'
  kind: 'collision' | 'missing_param_description' | 'missing_description' | 'vague_errors' | 'bloated_description' | 'oversized_schema' | 'opaque_param' | 'destructive_unflagged' | 'naming' | 'observed_vague_error' | 'bloated_result'
  tools: string[]
  title: string
  detail: string
  fix: string
  score?: number
}

const STOP = new Set('a an the and or of to for in on by with from this that is are be can use used using it its as at any all into which when whether you your if then than also not only returns return will may must should get list'.split(' '))

function terms(text: string) {
  return words(text)
    .filter((w) => w.length > 2 && !STOP.has(w))
    .map(singular)
}

function tfidfVectors(docs: string[][]) {
  const df = new Map<string, number>()
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) ?? 0) + 1)
  const n = docs.length
  return docs.map((d) => {
    const tf = new Map<string, number>()
    for (const t of d) tf.set(t, (tf.get(t) ?? 0) + 1)
    const v = new Map<string, number>()
    for (const [t, c] of tf) v.set(t, (c / d.length) * Math.log(1 + n / (df.get(t) ?? 1)))
    return v
  })
}
function cosine(a: Map<string, number>, b: Map<string, number>) {
  let dot = 0, na = 0, nb = 0
  for (const [t, x] of a) {
    na += x * x
    const y = b.get(t)
    if (y) dot += x * y
  }
  for (const y of b.values()) nb += y * y
  return na && nb ? dot / Math.sqrt(na * nb) : 0
}

const SYNONYMS: string[][] = [
  ['list', 'find', 'search', 'query', 'lookup', 'browse'],
  ['get', 'fetch', 'read', 'retrieve', 'show', 'describe'],
  ['send', 'email', 'notify', 'message', 'mail'],
  ['delete', 'remove', 'destroy', 'archive'],
  ['update', 'edit', 'modify', 'patch', 'set', 'change'],
  ['create', 'add', 'new', 'make', 'insert'],
]
const synonymGroup = (w: string) => SYNONYMS.findIndex((g) => g.includes(w))

export function lintSurface(surface: Pick<Introspection, 'tools'>, overrides: Overrides = {}): LintIssue[] {
  const tools = surface.tools.filter((t) => !overrides[t.name]?.hidden)
  const desc = (t: ToolInfo) => overrides[t.name]?.description ?? t.description ?? ''
  const issues: LintIssue[] = []

  // ── collisions ──
  const docs = tools.map((t) => [...terms(desc(t)), ...words(t.name).map(singular)])
  const vecs = tfidfVectors(docs)
  const classes = tools.map((t) => classify(t))
  for (let i = 0; i < tools.length; i++)
    for (let j = i + 1; j < tools.length; j++) {
      const a = tools[i]!, b = tools[j]!
      const textSim = cosine(vecs[i]!, vecs[j]!)
      const ca = classes[i]!, cb = classes[j]!
      const aw = words(a.name), bw = words(b.name)
      const sameIntent = synonymGroup(ca.verb) >= 0 && synonymGroup(ca.verb) === synonymGroup(cb.verb)
      const sameEntity = ca.entity === cb.entity || ca.entity === 'general' || cb.entity === 'general'
      // "send_invoice" vs "email_customer": verbs in one synonym group AND the description of one claims the other's job.
      const crossClaim = desc(a).toLowerCase().includes(singular(cb.entity)) && desc(b).toLowerCase().includes(singular(ca.entity))
      let score = textSim * 0.6 + (sameIntent && sameEntity ? 0.35 : 0) + (sameIntent && crossClaim ? 0.25 : 0)
      if (aw.join() === bw.join()) score = 1
      if (score < 0.42) continue
      const shared = [...vecs[i]!.keys()].filter((k) => vecs[j]!.has(k)).slice(0, 6)
      issues.push({
        id: `collision:${a.name}:${b.name}`,
        severity: score > 0.6 ? 'error' : 'warn',
        kind: 'collision',
        tools: [a.name, b.name],
        score: Math.min(1, score),
        title: `${a.name} and ${b.name} overlap`,
        detail: `${sameIntent ? `Both read as "${ca.verb}/${cb.verb}" on ${sameEntity ? ca.entity === 'general' ? cb.entity : ca.entity : 'similar data'}. ` : ''}Shared terms: ${shared.join(', ') || '—'}. An agent has no rule for choosing between them, so it will alternate or call both.`,
        fix: `Say in each description when to use it instead of the other (e.g. "Use for exact email lookups; for browsing use list_…"), or merge them.`,
      })
    }

  for (const t of tools) {
    const d = desc(t)
    const c = classify(t)
    const cost = estimateToolCost(t, overrides)
    if (!d.trim()) issues.push({ id: `nodesc:${t.name}`, severity: 'error', kind: 'missing_description', tools: [t.name], title: `${t.name} has no description`, detail: 'The model only sees the name and schema, and has to guess what it does and when.', fix: 'Write one or two sentences: what it does, when to use it, what it returns.' })
    else if (d.trim().length < 24) issues.push({ id: `shortdesc:${t.name}`, severity: 'warn', kind: 'missing_description', tools: [t.name], title: `${t.name}'s description is too thin`, detail: `"${d.trim()}" doesn't say when to use it or what comes back.`, fix: 'Add when-to-use and what-it-returns.' })
    if (cost.description > 350) issues.push({ id: `bloat:${t.name}`, severity: 'warn', kind: 'bloated_description', tools: [t.name], title: `${t.name}'s description costs ~${cost.description} tokens`, detail: `Paid on every request before the user says anything. Long reference docs belong in a resource or a skill, not the tool description.`, fix: 'Keep the description to purpose + when-to-use; move syntax reference into a SKILL.md or resource.' })
    if (cost.schema > 500) issues.push({ id: `schema:${t.name}`, severity: 'warn', kind: 'oversized_schema', tools: [t.name], title: `${t.name}'s schema costs ~${cost.schema} tokens`, detail: 'Large input schemas are paid upfront on every request.', fix: 'Trim rarely used optional params, flatten nesting, or split into focused tools.' })

    const missing: string[] = []
    const opaque: string[] = []
    walk(t.inputSchema, '', (path, s) => {
      if (!path) return
      if (!s.description && !s.enum && !(s.type === 'array' && s.items?.description)) missing.push(path)
      if ((s.type === 'object' && !s.properties && !s.additionalProperties) || (s.type === undefined && !s.enum && !s.anyOf && !s.oneOf && !s.$ref)) opaque.push(path)
    })
    if (missing.length) issues.push({ id: `paramdesc:${t.name}`, severity: missing.length > 1 ? 'warn' : 'info', kind: 'missing_param_description', tools: [t.name], title: `${t.name}: ${missing.length} param${missing.length > 1 ? 's' : ''} without description`, detail: missing.join(', '), fix: 'Describe format and meaning: units, id prefixes, examples ("Customer id, e.g. cus_123").' })
    if (opaque.length) issues.push({ id: `opaque:${t.name}`, severity: 'warn', kind: 'opaque_param', tools: [t.name], title: `${t.name}: untyped params`, detail: `${opaque.join(', ')} accept anything; the model will invent a shape.`, fix: 'Give each a type and properties.' })

    const mutating = t.annotations?.readOnlyHint !== true && ['create', 'update', 'delete', 'act'].includes(c.stage)
    if (mutating && d && !/error|fail|invalid|not found|already|must|only|unless|if the|returns?\b/i.test(d) && !t.outputSchema)
      issues.push({ id: `errors:${t.name}`, severity: 'info', kind: 'vague_errors', tools: [t.name], title: `${t.name} has no error contract`, detail: "It changes state, but neither its description nor an output schema says what failure looks like, so an agent can't tell a retryable error from a terminal one.", fix: 'State the failure cases ("Fails if the plan id is unknown; call list_plans") and return actionable error text with isError.' })
    if (c.stage === 'delete' && t.annotations?.destructiveHint === undefined)
      issues.push({ id: `destructive:${t.name}`, severity: 'info', kind: 'destructive_unflagged', tools: [t.name], title: `${t.name} isn't annotated destructive`, detail: 'Clients use destructiveHint to ask the user before running it.', fix: 'Set annotations.destructiveHint: true.' })
  }

  const styles = new Set(tools.map((t) => (/[A-Z]/.test(t.name) ? 'camel' : t.name.includes('-') ? 'kebab' : t.name.includes('.') ? 'dot' : 'snake')))
  if (styles.size > 1) issues.push({ id: 'naming', severity: 'info', kind: 'naming', tools: [], title: 'Mixed tool naming styles', detail: `Found ${[...styles].join(', ')} names.`, fix: 'Pick one convention (verb_noun snake_case is most common).' })

  const order = { error: 0, warn: 1, info: 2 }
  return issues.sort((a, b) => order[a.severity] - order[b.severity] || (b.score ?? 0) - (a.score ?? 0))
}

/** Issues only visible from real calls: vague errors and huge payloads. */
export function lintTraffic(events: TrafficEvent[]): LintIssue[] {
  const issues: LintIssue[] = []
  const byTool = new Map<string, TrafficEvent[]>()
  for (const e of events) byTool.set(e.tool, [...(byTool.get(e.tool) ?? []), e])
  for (const [tool, es] of byTool) {
    const vague = es.filter((e) => e.isError && (e.errorText ?? '').replace(/^(mcp )?error:?\s*/i, '').trim().length < 16)
    if (vague.length) {
      const sample = [...new Set(vague.map((e) => e.errorText))].slice(0, 2).map((s) => `"${s}"`).join(', ')
      issues.push({ id: `obs-error:${tool}`, severity: 'warn', kind: 'observed_vague_error', tools: [tool], title: `${tool} returned unhelpful errors ${vague.length}×`, detail: `Seen: ${sample}. The agent can't tell what to fix, so it retries blindly or gives up.`, fix: 'Return an error that says what was wrong and what to do next, e.g. which values are valid.' })
    }
    const avg = es.reduce((s, e) => s + e.resultTokens, 0) / es.length
    if (avg > 1500) issues.push({ id: `obs-bloat:${tool}`, severity: 'warn', kind: 'bloated_result', tools: [tool], title: `${tool} returns ~${Math.round(avg).toLocaleString()} tokens per call`, detail: 'Every call pours this into the context window, crowding out the task and raising cost.', fix: 'Return a summary by default; put the raw record behind a `fields` / `verbose` param or a resource.' })
  }
  return issues
}

function walk(s: JsonSchema | undefined, path: string, fn: (path: string, s: JsonSchema) => void) {
  if (!s || typeof s !== 'object') return
  fn(path, s)
  for (const [k, v] of Object.entries(s.properties ?? {})) walk(v, path ? `${path}.${k}` : k, fn)
  if (s.items && typeof s.items === 'object') walk(s.items, `${path}[]`, (p, x) => p !== `${path}[]` && fn(p, x))
}
