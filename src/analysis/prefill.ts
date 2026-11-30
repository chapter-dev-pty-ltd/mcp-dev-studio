// Pre-fill a tool's test form with values that will actually work.
//
// Every input is one of two kinds:
//   free  - something you can make up (a limit, a title, a date, a prompt).
//   ref   - something that must already exist (a user id, a world's name, an
//           app path). Inventing these just produces "not found".
//
// Free fields get a sensible made-up value. Refs only ever get real values,
// harvested from responses the server has already given (Try it, Playground,
// test runs, proxied traffic) and from arguments that worked before. When none
// are known yet, the plan names the tool that would list them.

import { randomUUID } from 'node:crypto'
import type { JsonSchema, ToolInfo, TrafficEvent } from '../types.js'
import { classify, singular, words, type Stage } from './surface.js'

/** A cached response: what a tool returned for some arguments. */
export interface Sample {
  tool: string
  at: string
  args?: unknown
  text: string
  source: TrafficEvent['source']
}

export interface Candidate {
  value: string
  label?: string
  /** Plain-language origin: "list_sets", "used in get_demo". */
  from: string
  at: string
  count: number
  /** Worked as an argument before (strongest signal). */
  proven: boolean
}

export interface FieldPlan {
  kind: 'ref' | 'free'
  /** What the form starts with; undefined leaves it empty. */
  value?: unknown
  /** Why it has that value: "last call", "from list_sets", "made up", "default". */
  why?: string
  placeholder?: string
  candidates: Candidate[]
  /** The tool that would list real values, when none are known. */
  lookup?: { tool: string; ready: boolean; missing: string[] }
}

export interface Prefill {
  tool: string
  fields: Record<string, FieldPlan>
  lastCall?: { args: Record<string, unknown>; at: string; source: string }
}

export interface PrefillContext {
  tools: ToolInfo[]
  samples: Sample[]
  traffic: TrafficEvent[]
}

// ── field kinds ──

const ID_NAME = /(^|_)(id|ids|uuid|uuids|slug)$|[a-z0-9](Id|ID|Ids|IDs|Uuid|Slug)$/
const REF_DESC = /\b(exact name|by (its )?name|by its (id|directory|url|number|path|slug)|saved \w+|one of the (app|project|user|team|workspace)['’]?s?\b|\b(id|ID|IDs)\b|from (list|get|find|search)_\w+)/i
const INVENT_DESC = /idempotenc|new uuid|random uuid|client-generated/i
/** Prose you write, whatever the description mentions. */
const FREE_TEXT = /^(prompt|request|instruction|instructions|message|body|content|text|brief|about|description|context|note|notes|comment|reason|query|q|search|title|summary|caption|subject)$/i
/** Things that live outside the server (GitHub, Slack…): real, but not listable here. */
const EXTERNAL = /^(repo|repository|owner|org|organization|username|login|handle|account|channel)$/i

function stripRefSuffix(name: string) {
  return name.replace(/(_?(id|ids|uuid|uuids|slug|name|path|key)|(Id|ID|Ids|IDs|Uuid|Slug|Name|Path|Key))$/, '')
}

/** The entity a field points at: appPath → app, demoId → demo, id → the tool's own. */
export function fieldEntity(name: string, toolEntity: string, known: Set<string> = new Set()) {
  const ws = words(stripRefSuffix(name))
  const last = ws[ws.length - 1]
  if (!last) return toolEntity
  // "pullRequest" → "pr" when that's what the server calls it (find_prs).
  const initials = ws.length > 1 ? ws.map((w) => w[0]).join('') : ''
  return !known.has(singular(last)) && known.has(initials) ? initials : singular(last)
}

export const isIdField = (name: string) => ID_NAME.test(name)

/** Tools a description names as the place a value comes from: "from list_demo_worlds", "as find_prs suggests". */
function mentionedTools(desc: string | undefined, tools: ToolInfo[]) {
  if (!desc) return []
  const esc = (n: string) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return tools.filter((t) => new RegExp(`\\b(from|as|by|via|returned by|listed by|see|in)\\s+\`?${esc(t.name)}\\b`, 'i').test(desc)).map((t) => t.name)
}

/** For a bare `id`, the description often names the entity: "The set to promote." */
function entityFromDescription(desc: string | undefined, known: Set<string>) {
  return words(desc ?? '').map(singular).find((w) => known.has(w))
}

interface Ctx extends PrefillContext {
  classes: Map<string, { stage: Stage; entity: string }>
  known: Set<string>
}

function withClasses(ctx: PrefillContext): Ctx {
  // Two passes, like the product map: entities are the nouns of list/create tools.
  const known = new Set<string>()
  for (const t of ctx.tools) {
    const c = classify(t)
    if (c.stage === 'list' || c.stage === 'create') known.add(c.entity)
  }
  return { ...ctx, known, classes: new Map(ctx.tools.map((t) => [t.name, classify(t, undefined, known)])) }
}

function sourceTools(ctx: Ctx, tool: ToolInfo, field: string, schema: JsonSchema, entity: string) {
  const order: Record<string, number> = { list: 0, read: 2, create: 3, status: 4 }
  const byEntity = ctx.tools
    .filter((t) => t.name !== tool.name && ctx.classes.get(t.name)?.entity === entity && order[ctx.classes.get(t.name)!.stage] !== undefined)
    .sort((a, b) => order[ctx.classes.get(a.name)!.stage]! - order[ctx.classes.get(b.name)!.stage]!)
    .map((t) => t.name)
  return [...new Set([...mentionedTools(schema.description, ctx.tools).filter((n) => n !== tool.name), ...byEntity])]
}

function isRef(ctx: Ctx, tool: ToolInfo, field: string, schema: JsonSchema, entity: string, sources: string[]) {
  if (schema.enum || schema.type === 'boolean' || schema.type === 'number' || schema.type === 'integer' || schema.type === 'object') return false
  if (INVENT_DESC.test(schema.description ?? '') || schema.format === 'date' || schema.format === 'date-time' || FREE_TEXT.test(field)) return false
  if (EXTERNAL.test(field)) return true
  const cls = ctx.classes.get(tool.name)
  // Naming the thing you're creating is yours to make up.
  if (cls?.stage === 'create' && entity === cls.entity && !isIdField(field)) return false
  if (isIdField(field)) return true
  if (REF_DESC.test(schema.description ?? '')) return true
  // A field named after an entity the server can list ("world", "appPath").
  return sources.some((s) => ctx.classes.get(s)?.stage === 'list')
}

// ── harvesting values out of responses ──

interface Found { value: string; label?: string; key?: string; idLike: boolean }

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const PREFIXED = /\b[a-z]{2,8}_(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{3,}\b/g
const URL_RE = /https?:\/\/[^\s)<>"'`]+/g
const STOP_HEADS = /^(note|tip|hint|warning|error|next|total|example|e\.g|i\.e|usage|returns?|result|status|summary|nothing|none|no|only|use|set|try|see)$/i
const looksId = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(s) || /^[a-z]{2,8}_[A-Za-z0-9]*\d/.test(s) || /^\d{1,12}$/.test(s) || /^[A-Za-z0-9_-]{16,}$/.test(s)

function parseJson(text: string): unknown {
  const t = text.trim()
  const fenced = /```(?:json)?\s*\n([\s\S]*?)```/.exec(t)
  for (const s of [t, fenced?.[1]]) {
    if (!s || !/^\s*[[{]/.test(s)) continue
    try {
      return JSON.parse(s)
    } catch {
      /* not JSON */
    }
  }
  return undefined
}

const LABEL_KEYS = ['name', 'title', 'label', 'displayName', 'display_name', 'email', 'login', 'slug', 'description']

function walkJson(node: unknown, out: Found[], depth = 0) {
  if (depth > 6 || out.length > 400) return
  if (Array.isArray(node)) return node.slice(0, 100).forEach((n) => walkJson(n, out, depth + 1))
  if (!node || typeof node !== 'object') return
  const o = node as Record<string, unknown>
  const labelKey = LABEL_KEYS.find((k) => typeof o[k] === 'string')
  // No name-like key: describe it by its first couple of short plain values ("draft · 1200").
  const label = labelKey
    ? String(o[labelKey]).slice(0, 80)
    : Object.entries(o)
        .filter(([k, v]) => (typeof v === 'string' || typeof v === 'number') && !isIdField(k) && k !== 'id' && String(v).length <= 40)
        .slice(0, 2)
        .map(([, v]) => String(v))
        .join(' · ') || undefined
  for (const [k, v] of Object.entries(o)) {
    if (typeof v === 'string' || typeof v === 'number') {
      const s = String(v)
      if (!s || s.length > 200) continue
      out.push({ value: s, key: k, label: k === labelKey ? undefined : label, idLike: isIdField(k) || looksId(s) })
    } else walkJson(v, out, depth + 1)
  }
}

function walkProse(text: string, out: Found[]) {
  for (const raw of text.split('\n').slice(0, 300)) {
    const line = raw.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim()
    if (!line || line.length > 400) continue
    const quoted = /["“]([^"”]{2,80})["”]/.exec(line)?.[1]
    const ids = [...new Set([...(line.match(UUID) ?? []), ...(line.match(PREFIXED) ?? [])])]
    for (const id of ids) out.push({ value: id, idLike: true, label: quoted ?? (line.replace(id, '').replace(/^[\s:—–-]+/, '').slice(0, 80) || undefined) })
    if (quoted && ids.length === 1) out.push({ value: quoted, idLike: false, label: ids[0] })
    for (const u of line.match(URL_RE) ?? []) out.push({ value: u.replace(/[.,;]+$/, ''), idLike: false })
    for (const m of line.matchAll(/`([^`\n]{1,120})`/g)) out.push({ value: m[1]!, idLike: looksId(m[1]!) })
    // "website (owner/repo)", "Default (default): Gray backdrop", "apps/web — the dashboard"
    const head = /^\*{0,2}([^:(—–\n]{1,60}?)\*{0,2}\s*(?:\(([^()\s]{1,80})\))?\s*(?::|—|–|\s-\s|\(|$)/.exec(line)
    if (head && line !== head[1] && !ids.includes(head[1]!.trim())) {
      const h = head[1]!.trim()
      const nWords = h.split(/\s+/).length
      const rest = line.slice(head[0].length).trim()
      if (h && nWords <= 6 && !STOP_HEADS.test(h.split(/\s+/)[0]!) && !/[.!?]$/.test(h)) out.push({ value: h, label: rest.slice(0, 80) || undefined, idLike: looksId(h) })
      // "Default (default)": the same name twice is one value.
      if (head[2] && head[2].toLowerCase() !== h.toLowerCase()) out.push({ value: head[2], label: h, idLike: looksId(head[2]) })
    }
  }
}

export function extractValues(text: string): Found[] {
  const out: Found[] = []
  const json = parseJson(text)
  if (json !== undefined) walkJson(json, out)
  else walkProse(text, out)
  return out
}

/** Does a value found in a response fit this field? */
function fits(f: Found, field: string, wantsId: boolean, json: boolean) {
  if (wantsId ? !f.idLike : f.idLike && !json) return false
  if (!json) return true
  const k = f.key ?? ''
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (norm(k) === norm(field)) return true
  if (wantsId) return k === 'id' || isIdField(k)
  const suffix = /(Path|path|Name|name|Slug|slug|Url|url|Key|key)$/.exec(field)?.[1]?.toLowerCase()
  return suffix ? norm(k).endsWith(suffix) : ['name', 'title', 'slug', 'path', 'key'].includes(k)
}

// ── making values up ──

const today = (offsetDays = 0) => new Date(Date.now() + offsetDays * 86400_000).toISOString().slice(0, 10)

/** A plausible value you can invent, or undefined when there isn't one. */
export function invent(name: string, s: JsonSchema, entity: string, required: boolean): { value: unknown; why: string } | undefined {
  if (s.default !== undefined) return { value: s.default, why: 'default' }
  if (s.const !== undefined) return { value: s.const, why: 'fixed' }
  if (Array.isArray(s.examples) && s.examples.length) return { value: s.examples[0], why: 'example' }
  if (s.enum?.length) return required ? { value: s.enum[0], why: 'first option' } : undefined
  const n = name.toLowerCase()
  const desc = s.description ?? ''
  const type = Array.isArray(s.type) ? s.type.find((t) => t !== 'null') : s.type
  const madeUp = (value: unknown) => ({ value, why: 'made up' })
  if (type === 'boolean') return required ? madeUp(false) : undefined
  if (type === 'integer' || type === 'number') {
    const min = typeof s.minimum === 'number' ? s.minimum : undefined
    const max = typeof s.maximum === 'number' ? s.maximum : undefined
    let v = /limit|max|count|size|per_?page|top|^n$|turns|results/.test(n) ? 5 : /page/.test(n) ? 1 : /offset|skip|cursor/.test(n) ? 0 : /days|hours/.test(n) ? 7 : /amount|price|cents|total/.test(n) ? 1000 : (min ?? 1)
    if (min !== undefined && v < min) v = min
    if (max !== undefined && v > max) v = max
    return madeUp(v)
  }
  if (type === 'array') {
    const items = s.items as JsonSchema | undefined
    if (!required) return undefined
    return madeUp(items?.enum?.length ? [items.enum[0]] : [])
  }
  if (type === 'object') {
    if (!required) return undefined
    const props = s.properties ?? {}
    const req = new Set(s.required ?? [])
    const obj: Record<string, unknown> = {}
    for (const [k, ps] of Object.entries(props)) if (req.has(k)) obj[k] = invent(k, ps, entity, true)?.value ?? ''
    return madeUp(obj)
  }
  // strings
  if (s.format === 'uuid' || INVENT_DESC.test(desc)) return required ? madeUp(randomUUID()) : undefined
  if (s.format === 'date-time') return madeUp(new Date().toISOString())
  if (s.format === 'date' || /YYYY-MM-DD/.test(desc) || /^(since|from|start|after)(_?date)?$/.test(n)) return madeUp(/^(since|from|start|after)/.test(n) ? today(-30) : today())
  if (/^(until|to|end|before)(_?date)?$/.test(n)) return madeUp(today())
  if (!required) return undefined
  if (s.format === 'email' || /email/.test(n)) return madeUp('test@example.com')
  if (s.format === 'uri' || /url|uri|link|href/.test(n)) return madeUp('https://example.com')
  if (/phone/.test(n)) return madeUp('+15555550100')
  if (/colou?r/.test(n)) return madeUp('#6b5ad6')
  if (/currency/.test(n)) return madeUp('USD')
  if (/locale|lang/.test(n)) return madeUp('en')
  if (/branch/.test(n)) return madeUp('main')
  if (/^(name|title|label|display_?name|subject)$/.test(n) || /name$|title$/.test(n)) return madeUp(`Test ${entity === 'general' ? 'item' : entity}`)
  if (/^(q|query|search|keywords?|term)$/.test(n)) return madeUp(entity === 'general' ? 'test' : entity)
  if (/prompt|request|instruction|message|body|content|text|brief|about|description|note|comment|reason|context/.test(n)) return madeUp(`A quick test from MCP Dev Studio${entity !== 'general' ? ` for this ${entity}` : ''}.`)
  return madeUp('test')
}

const egExample = (desc?: string) => /\be\.g\.?,?\s+([^\s,;)]+)/.exec(desc ?? '')?.[1]?.replace(/[.]$/, '')

// ── the plan ──

export function planPrefill(toolName: string, input: PrefillContext, depth = 1): Prefill | undefined {
  const ctx = withClasses(input)
  const tool = ctx.tools.find((t) => t.name === toolName)
  if (!tool) return
  const props = tool.inputSchema?.properties ?? {}
  const required = new Set(tool.inputSchema?.required ?? [])
  const toolEntity = ctx.classes.get(tool.name)?.entity ?? 'general'

  // The last call that worked, preferring the Try-it server (same process as this form).
  const ok = ctx.traffic.filter((e) => !e.isError && e.args && typeof e.args === 'object').sort((a, b) => b.ts.localeCompare(a.ts))
  const last = ok.find((e) => e.tool === tool.name && e.source === 'sandbox') ?? ok.find((e) => e.tool === tool.name)
  const lastArgs = (last?.args ?? {}) as Record<string, unknown>

  const fields: Record<string, FieldPlan> = {}
  for (const [field, schema] of Object.entries(props)) {
    const entity = /^(id|ids|uuid|slug)$/.test(field) ? (entityFromDescription(schema.description, ctx.known) ?? toolEntity) : fieldEntity(field, toolEntity, ctx.known)
    const sources = sourceTools(ctx, tool, field, schema, entity)
    const ref = isRef(ctx, tool, field, schema, entity, sources)
    const req = required.has(field)
    const plan: FieldPlan = { kind: ref ? 'ref' : 'free', candidates: [] }

    if (ref) {
      plan.candidates = candidatesFor(ctx, tool, field, entity, sources)
      const eg = egExample(schema.description)
      plan.placeholder = plan.candidates[0] ? undefined : eg ? `e.g. ${eg}` : undefined
      // Only a list (or a read that needs nothing) can tell you which values exist.
      const lister = sources.find((s) => {
        const t = ctx.tools.find((x) => x.name === s)
        const st = ctx.classes.get(s)?.stage
        return t && !t.annotations?.destructiveHint && (st === 'list' || (st === 'read' && !(t.inputSchema?.required ?? []).length))
      })
      if (lister && depth > 0) {
        const sub = planPrefill(lister, input, depth - 1)
        const missing = Object.entries(sub?.fields ?? {})
          .filter(([k, f]) => (ctx.tools.find((t) => t.name === lister)?.inputSchema?.required ?? []).includes(k) && f.value === undefined)
          .map(([k]) => k)
        plan.lookup = { tool: lister, ready: missing.length === 0, missing }
      }
    } else if (/^(q|query|search|keywords?|term)$/i.test(field) && !schema.enum) {
      // Search for something that exists: a name the server has shown us.
      const seen = ctx.samples.filter((x) => ctx.classes.get(x.tool)?.entity === toolEntity)
      const names = (x: Sample) => extractValues(x.text).filter((f) => !f.idLike && (f.key === undefined || ['name', 'title', 'label', 'displayName', 'display_name'].includes(f.key)))
      plan.candidates = dedupe(seen.flatMap((x) => names(x).map((f) => ({ value: f.value, from: x.tool, at: x.at, count: 1, proven: false }))))
        .filter((c) => !/[@/]|^https?:/.test(c.value) && c.value.length <= 60)
        .slice(0, 20)
      const made = invent(field, schema, toolEntity, req)
      if (req && plan.candidates[0]) Object.assign(plan, { value: plan.candidates[0].value, why: `a name from ${plan.candidates[0].from}` })
      else if (made && req) Object.assign(plan, made)
    } else {
      const made = invent(field, schema, toolEntity, req)
      const eg = egExample(schema.description)
      if (made && req) Object.assign(plan, made)
      else if (made) plan.placeholder = String(typeof made.value === 'object' ? JSON.stringify(made.value) : made.value)
      else if (eg) plan.placeholder = `e.g. ${eg}`
    }

    if (field in lastArgs && lastArgs[field] !== undefined && lastArgs[field] !== '') {
      plan.value = lastArgs[field]
      plan.why = 'last call'
    } else if (ref && req && plan.candidates[0]) {
      plan.value = plan.candidates[0].value
      plan.why = plan.candidates[0].proven ? `worked in ${plan.candidates[0].from.replace(/^used in /, '')}` : `from ${plan.candidates[0].from}`
    }
    fields[field] = plan
  }
  return { tool: tool.name, fields, lastCall: last ? { args: lastArgs, at: last.ts, source: last.source } : undefined }
}

function candidatesFor(ctx: Ctx, tool: ToolInfo, field: string, entity: string, sources: string[]): Candidate[] {
  const wantsId = isIdField(field)
  const generic = /^(id|ids|name|slug|key|path)$/.test(field)
  const sameEntity = (t: string) => ctx.classes.get(t)?.entity === entity
  const byValue = new Map<string, Candidate>()
  const add = (value: string, from: string, at: string, proven: boolean, label?: string) => {
    if (!value || value.length > 200) return
    const c = byValue.get(value)
    if (c) {
      c.count++
      c.proven ||= proven
      if (proven && !c.from.startsWith('used in')) c.from = from
      if (at > c.at) c.at = at
      c.label ??= label
    } else byValue.set(value, { value, label, from, at, count: 1, proven })
  }

  // 1. Arguments that worked: same field name anywhere, or an id field of the same entity.
  for (const e of ctx.traffic) {
    if (e.isError || !e.args || typeof e.args !== 'object') continue
    for (const [k, v] of Object.entries(e.args as Record<string, unknown>)) {
      const vals = Array.isArray(v) ? v : [v]
      const match = generic ? k === field && sameEntity(e.tool) : k === field || (wantsId && isIdField(k) && fieldEntity(k, ctx.classes.get(e.tool)?.entity ?? '', ctx.known) === entity)
      if (!match) continue
      for (const x of vals) if (typeof x === 'string' || typeof x === 'number') add(String(x), `used in ${e.tool}`, e.ts, true)
    }
  }

  // 2. Values in cached responses from the tools that list or create this entity.
  const fromTools = new Set(sources)
  for (const s of ctx.samples) {
    if (!fromTools.has(s.tool) && !(wantsId && sameEntity(s.tool))) continue
    const json = parseJson(s.text) !== undefined
    for (const f of extractValues(s.text)) if (fits(f, field, wantsId, json)) add(f.value, s.tool, s.at, false, f.label)
  }

  return [...byValue.values()]
    .filter((c) => c.value !== tool.name)
    .sort((a, b) => Number(b.proven) - Number(a.proven) || b.at.localeCompare(a.at) || b.count - a.count)
    .slice(0, 30)
}

function dedupe(cs: Candidate[]) {
  const m = new Map<string, Candidate>()
  for (const c of cs) if (!m.has(c.value)) m.set(c.value, c)
  return [...m.values()]
}

/** Turn form values (strings from inputs) into call arguments, per the schema. */
export function coerceArgs(tool: ToolInfo, values: Record<string, unknown>) {
  const out: Record<string, unknown> = {}
  for (const [k, s] of Object.entries(tool.inputSchema?.properties ?? {})) {
    const v = values[k]
    if (v === '' || v === undefined || v === null) continue
    const type = Array.isArray(s.type) ? s.type.find((t) => t !== 'null') : s.type
    if ((type === 'number' || type === 'integer') && typeof v === 'string') out[k] = Number(v)
    else if ((type === 'array' || type === 'object') && typeof v === 'string') out[k] = JSON.parse(v)
    else out[k] = v
  }
  return out
}
