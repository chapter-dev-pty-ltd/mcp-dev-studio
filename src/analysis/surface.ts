// Turns a flat tool list into a product map: domain entities, the lifecycle
// stages each one covers, the id dependencies between them, the journeys an
// agent can actually finish, and the gaps / dead ends where it can't.
//
// Everything here is deterministic and offline: it reads tool names, input
// schemas and descriptions. It is a heuristic, so every inferred fact carries
// the evidence it came from and the UI shows it.

import type { Introspection, ToolInfo } from '../types.js'

export type Stage = 'create' | 'read' | 'list' | 'update' | 'delete' | 'act' | 'status'
export const STAGES: Stage[] = ['list', 'read', 'create', 'update', 'act', 'status', 'delete']

const VERBS: Record<string, Stage> = {}
const verbs = (stage: Stage, ws: string) => ws.split(' ').forEach((w) => (VERBS[w] = stage))
verbs('create', 'create add new insert register make open start schedule invite upload issue generate draft post submit import provision')
verbs('read', 'get fetch read retrieve show describe view preview inspect load download')
verbs('list', 'list search find query browse lookup filter enumerate')
verbs('update', 'update edit modify set patch rename change assign move configure upsert replace toggle enable disable tag label merge')
verbs('delete', 'delete remove archive cancel destroy revoke close void terminate unsubscribe deactivate purge drop')
verbs('status', 'status check poll track wait monitor health')
verbs('act', 'promote send publish run execute export sync notify email approve reject refund charge pay deploy trigger render share reply comment invoke resend retry apply record take')
// UI / device actions (browser automation, devtools, desktop control surfaces)
verbs('act', 'click tap fill type press hover scroll drag drop zoom pinch swipe navigate goto screenshot capture wait focus blur select check uncheck evaluate eval log')

const STOP = new Set(['up', 'double', 'right', 'left', 'middle', 'single', 'multi', 'by', 'for', 'to', 'from', 'of', 'the', 'a', 'an', 'all', 'my', 'with', 'and', 'or', 'in', 'on', 'info', 'details', 'data', 'item', 'items', 'records', 'record', 'tool', 'v2'])

const NOUNY = new Set(['set', 'log', 'record', 'draft', 'issue', 'post', 'check', 'comment', 'tag', 'label', 'export', 'import', 'charge', 'email', 'share', 'drop', 'type', 'reply', 'upload', 'download', 'preview', 'view', 'schedule', 'run', 'filter'])

export function words(name: string) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

export function singular(w: string) {
  if (w.endsWith('ies') && w.length > 4) return w.slice(0, -3) + 'y'
  if (/(ss|us|is)$/.test(w)) return w
  if (/(sh|ch|x|z)es$/.test(w)) return w.slice(0, -2)
  if (w.endsWith('s') && w.length >= 3) return w.slice(0, -1)
  return w
}

/** A prefix shared by most tools ("acme_", "github."), which is not a noun. */
function commonPrefix(tools: ToolInfo[]): string | undefined {
  if (tools.length < 3) return
  const counts = new Map<string, number>()
  for (const t of tools) {
    const w = words(t.name)[0]
    if (w && !VERBS[w]) counts.set(w, (counts.get(w) ?? 0) + 1)
  }
  const [top] = [...counts.entries()].sort((a, b) => b[1] - a[1])
  return top && top[1] / tools.length >= 0.6 ? top[0] : undefined
}

export interface ToolClass {
  tool: string
  stage: Stage
  entity: string
  verb: string
  consumes: string[] // entities whose ids it needs (required params)
  optionalRefs: string[]
  evidence: string
}

export function classify(t: ToolInfo, prefix?: string, known: Set<string> = new Set()): ToolClass {
  let ws = words(t.name)
  if (prefix && ws[0] === prefix && ws.length > 1) ws = ws.slice(1)
  // Some verbs are nouns at the end of a name: "promote_demo_set", "get_audit_log", "create_draft".
  const isVerb = (w: string, i: number) => !!VERBS[w] && !(i === ws.length - 1 && i > 0 && NOUNY.has(w))
  const verbIdx = ws.findIndex(isVerb)
  const verb = verbIdx >= 0 ? ws[verbIdx]! : ''
  let stage: Stage = verb ? VERBS[verb]! : 'act'
  let evidence = ''
  const nouns = ws.filter((w, i) => i !== verbIdx && !STOP.has(w) && !isVerb(w, i))
  // A bare verb ("click", "fill", "search") is an action on the whole surface, not an entity.
  if (!nouns.length && verb) return { tool: t.name, stage: VERBS[verb] === 'list' ? 'list' : stage, entity: 'general', verb, consumes: [], optionalRefs: [], evidence: `bare verb "${verb}"` }
  if (/^set_?up/.test(ws.join('_'))) stage = 'create'
  // "get_invoice_status" → status on invoice
  if (ws.includes('status') && stage === 'read') stage = 'status'
  // "action_log" (readOnly, "Return the log…") is a read, whatever its last word looks like.
  if (stage === 'act' && (t.annotations?.readOnlyHint === true || /^(return|returns|get|gets|list|lists|show|shows|read|reads|fetch|fetches|view)\b/i.test((t.description ?? '').trim()))) {
    stage = 'read'
    evidence = ''
  }
  let entity = nouns.length ? singular(nouns[nouns.length - 1]!) : ''
  // Prefer a noun that is a known entity ("send_invoice_reminder" → invoice)
  // The last noun wins if it's a real entity ("list_demo_worlds" → world); otherwise an earlier
  // real entity does ("get_demo_timeline" → demo, "send_invoice_reminder" → invoice).
  if (!known.has(entity)) {
    const knownNoun = nouns.map(singular).reverse().find((n) => known.has(n))
    if (knownNoun) entity = knownNoun
  }
  evidence = evidence || (verb ? `verb "${verb}" in name` : 'no lifecycle verb in name')

  const props = t.inputSchema?.properties ?? {}
  const required = new Set(t.inputSchema?.required ?? [])
  const refs = Object.keys(props)
    .map((p) => ({ p, m: /^(.*?)_?(id|ids|uuid|key|slug)$/i.exec(p) }))
    .filter((x) => x.m && x.m[1])
    .map((x) => ({ entity: singular(words(x.m![1]!).pop() ?? ''), required: required.has(x.p) }))
    .filter((x) => x.entity)

  if (!entity) {
    const ownRef = refs.find((r) => r.required)
    if (ownRef) {
      entity = ownRef.entity
      evidence += `; entity from ${ownRef.entity}_id param`
    } else entity = 'general'
  }
  const consumes = [...new Set(refs.filter((r) => r.required && !(r.entity === entity && stage === 'create')).map((r) => r.entity))]
  const optionalRefs = [...new Set(refs.filter((r) => !r.required).map((r) => r.entity))]
  // A list/search whose only required input is a free-text query is discovery, not consumption.
  return { tool: t.name, stage, entity, verb, consumes, optionalRefs, evidence }
}

export interface EntityNode {
  entity: string
  tools: Partial<Record<Stage, string[]>>
  consumers: string[] // tools (of any entity) that require this entity's id
  dependsOn: string[] // entities this entity's tools require ids of
  coverage: number // 0..1 of expected stages
  expected: Stage[]
}

export interface Gap {
  id: string
  severity: 'high' | 'medium' | 'low'
  entity: string
  kind: 'dead_end' | 'missing_stage' | 'write_only' | 'fire_and_forget' | 'undiscoverable_id'
  title: string
  detail: string
  tools: string[]
  suggestion: string
}

export interface Journey {
  id: string
  entity: string
  name: string
  steps: { stage: Stage; tool?: string; label: string }[]
  completable: boolean
  missing: string[]
}

export interface ProductMap {
  entities: EntityNode[]
  classes: ToolClass[]
  gaps: Gap[]
  journeys: Journey[]
  edges: { from: string; to: string; via: string[] }[] // entity → entity it needs ids from
}

export function buildProductMap(surface: Pick<Introspection, 'tools' | 'resources'>): ProductMap {
  const tools = surface.tools
  const prefix = commonPrefix(tools)
  // Two passes: first-pass entities make the second pass prefer real nouns.
  // Real entities are the ones something lists, creates or reads by name; sub-parts (timeline, scenes) aren't.
  const first = tools.map((t) => classify(t, prefix))
  const known = new Set(first.filter((c) => ['list', 'create'].includes(c.stage) && c.entity !== 'general').map((c) => c.entity))
  const classes = tools.map((t) => classify(t, prefix, known))

  // Generic searches ("search_records") belong to every entity they mention.
  const entities = new Map<string, EntityNode>()
  const node = (e: string) => {
    if (!entities.has(e)) entities.set(e, { entity: e, tools: {}, consumers: [], dependsOn: [], coverage: 0, expected: [] })
    return entities.get(e)!
  }
  for (const c of classes) {
    const n = node(c.entity)
    ;(n.tools[c.stage] ??= []).push(c.tool)
    for (const dep of c.consumes) {
      node(dep).consumers.push(c.tool)
      if (dep !== c.entity && !n.dependsOn.includes(dep)) n.dependsOn.push(dep)
    }
  }
  // A "general" search tool that mentions an entity in its description counts as discovery for it.
  for (const c of classes.filter((c) => c.entity === 'general' && c.stage === 'list')) {
    const desc = (tools.find((t) => t.name === c.tool)?.description ?? '').toLowerCase()
    for (const n of entities.values()) if (n.entity !== 'general' && desc.includes(n.entity)) (n.tools.list ??= []).push(c.tool)
  }

  const gaps: Gap[] = []
  const gap = (g: Omit<Gap, 'id'>) => gaps.push({ ...g, id: `${g.kind}:${g.entity}:${g.tools.join(',')}` })
  for (const n of entities.values()) {
    if (n.entity === 'general') continue
    const has = (s: Stage) => !!n.tools[s]?.length
    const isAsync = has('act') || (n.tools.create ?? []).some((t) => /job|run|task|export|build|deploy/.test(t))
    n.expected = ['list', 'read', 'create', 'update', 'delete', ...(isAsync ? (['status'] as Stage[]) : [])]
    if (!has('create') && !has('update') && !has('delete')) n.expected = ['list', 'read'] // a read-only entity
    if (n.consumers.length && !has('create') && !has('list') && !has('read')) n.expected = ['list'] // referenced-only entity
    const present = n.expected.filter((s) => has(s) || (s === 'read' && has('list')) || (s === 'status' && has('read')))
    n.coverage = n.expected.length ? present.length / n.expected.length : 1

    const discoverable = has('list') || has('read') || has('create')
    if (n.consumers.length && !discoverable) {
      gap({
        severity: 'high',
        entity: n.entity,
        kind: 'undiscoverable_id',
        title: `No way to discover ${an(n.entity)} id`,
        detail: `${n.consumers.join(', ')} require${n.consumers.length === 1 ? 's' : ''} ${an(n.entity)} id, but no tool lists, finds or creates ${n.entity}s.${resourceHint(surface, n.entity)}`,
        tools: n.consumers,
        suggestion: `Add list_${n.entity}s, or accept a ${n.entity} name and resolve it server-side.`,
      })
    }
    if (has('create') && !has('list') && !has('read')) {
      gap({ severity: 'high', entity: n.entity, kind: 'write_only', title: `${cap(n.entity)} is write-only`, detail: `An agent can create ${an(n.entity)} but never look one up again to verify it or reference it later.`, tools: n.tools.create!, suggestion: `Add get_${n.entity} and list_${n.entity}s.` })
    }
    if (has('create') && !has('delete')) {
      const terminal = terminalStates(surface.tools, n)
      gap({ severity: terminal.length ? 'high' : 'medium', entity: n.entity, kind: 'dead_end', title: `${cap(n.entity)}s can't be ended`, detail: `${n.tools.create!.join(', ')} creates ${n.entity}s, but nothing cancels, archives or deletes one.${terminal.length ? ` The schema knows the state ${terminal.map((x) => `"${x}"`).join(', ')}, but no tool can put ${an(n.entity)} there.` : ''} "Cancel this ${n.entity}" requests dead-end.`, tools: n.tools.create!, suggestion: `Add cancel_${n.entity} (or delete_/archive_) with a clear error contract.` })
    }
    if (has('create') && !has('update')) {
      gap({ severity: 'medium', entity: n.entity, kind: 'missing_stage', title: `${cap(n.entity)}s can't be changed`, detail: `Once created, ${an(n.entity)} can't be modified. Agents will try to delete-and-recreate, or give up.`, tools: n.tools.create!, suggestion: `Add update_${n.entity}.` })
    }
    if (has('act') && !has('status') && !has('read') && !has('list')) {
      gap({ severity: 'medium', entity: n.entity, kind: 'fire_and_forget', title: `${cap(n.entity)} actions are fire-and-forget`, detail: `${n.tools.act!.join(', ')} can't be checked afterwards: no status or read tool.`, tools: n.tools.act!, suggestion: `Add get_${n.entity}_status, or return a final state from the action.` })
    }
  }
  // Required non-id params that look like references to a catalog no tool exposes ("plan").
  for (const t of tools) {
    const props = t.inputSchema?.properties ?? {}
    for (const p of t.inputSchema?.required ?? []) {
      const s = props[p]
      const desc = (s?.description ?? '').toLowerCase()
      if (!s || s.enum || !/\bid\b|identifier/.test(desc) || /_?id$/i.test(p)) continue
      const e = singular(words(p).pop() ?? p)
      if (entities.has(e) && (entities.get(e)!.tools.list || entities.get(e)!.tools.read)) continue
      gap({
        severity: 'high',
        entity: e,
        kind: 'undiscoverable_id',
        title: `No tool exposes ${e} ids`,
        detail: `${t.name}.${p} expects ${an(e)} id ("${s.description}") but no tool lists ${e}s, and it isn't an enum.${resourceHint(surface, e)}`,
        tools: [t.name],
        suggestion: `Make ${p} an enum, or add list_${e}s.`,
      })
      if (!entities.has(e)) node(e).expected = ['list']
      node(e).consumers.push(t.name)
      const owner = node(classify(t, prefix, known).entity)
      if (!owner.dependsOn.includes(e)) owner.dependsOn.push(e)
    }
  }

  const journeys: Journey[] = []
  for (const n of entities.values()) {
    if (n.entity === 'general') continue
    const pick = (s: Stage) => n.tools[s]?.[0]
    const j = (name: string, stages: [Stage, string][]) => {
      const steps = stages.map(([stage, label]) => ({ stage, label, tool: pick(stage) ?? (stage === 'read' ? pick('list') : undefined) }))
      const missing = steps.filter((s) => !s.tool).map((s) => s.label)
      // A journey that needs another entity's id inherits that entity's discoverability.
      for (const dep of n.dependsOn) {
        const d = entities.get(dep)
        if (d && !d.tools.list && !d.tools.read && !d.tools.create) missing.push(`discover ${dep} id`)
      }
      journeys.push({ id: `${n.entity}:${name}`, entity: n.entity, name, steps, completable: missing.length === 0, missing })
    }
    if (n.tools.create || n.tools.update || n.tools.delete) {
      // Only journeys the surface implies: you can't "change" a thing nothing creates or edits.
      if (n.tools.create) j(`Create ${an(n.entity)} and confirm it`, [['create', 'create'], ['read', 'verify']])
      if (n.tools.create || n.tools.update) j(`Find and change ${an(n.entity)}`, [['list', 'find'], ['update', 'change']])
      j(`Cancel / remove ${an(n.entity)}`, [['list', 'find'], ['delete', 'end']])
      if (n.tools.act) j(`${cap(n.tools.act[0]!.replace(/_/g, ' '))} and check the result`, [['list', 'find'], ['act', 'act'], ['read', 'check']])
    } else if (n.tools.list || n.tools.read) {
      // A read that needs no id of its own entity is a complete lookup by itself.
      const selfContained = !n.tools.list && (n.tools.read ?? []).some((t) => !classes.find((c) => c.tool === t)?.consumes.length && !tools.find((x) => x.name === t)?.inputSchema?.required?.some((p) => /id$/i.test(p)))
      j(`Look up ${an(n.entity)}`, selfContained ? [['read', 'inspect']] : [['list', 'find'], ['read', 'inspect']])
    }
  }

  const edges: ProductMap['edges'] = []
  for (const n of entities.values())
    for (const dep of n.dependsOn) edges.push({ from: n.entity, to: dep, via: classes.filter((c) => c.entity === n.entity && c.consumes.includes(dep)).map((c) => c.tool) })

  const order = { high: 0, medium: 1, low: 2 }
  gaps.sort((a, b) => order[a.severity] - order[b.severity])
  const list = [...entities.values()].sort((a, b) => (a.entity === 'general' ? 1 : b.entity === 'general' ? -1 : count(b) - count(a)))
  return { entities: list, classes, gaps, journeys, edges }
}

const count = (n: EntityNode) => Object.values(n.tools).reduce((s, t) => s + (t?.length ?? 0), 0)
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
function resourceHint(surface: Pick<Introspection, 'resources'>, entity: string) {
  const r = surface.resources.find((r) => r.uri.toLowerCase().includes(entity) || r.name.toLowerCase().includes(entity))
  return r ? ` They only appear in the resource ${r.uri}, which most agents never read unprompted.` : ''
}

const an = (w: string) => (/^[aeiou]/.test(w) ? `an ${w}` : `a ${w}`)
const TERMINAL = /^(cancel+ed|void(ed)?|archived|closed|deleted|churned|terminated|revoked|ended|inactive)$/
/** Terminal enum values on any of this entity's tools' params ("cancelled"). */
function terminalStates(tools: ToolInfo[], n: EntityNode) {
  const names = new Set(Object.values(n.tools).flat())
  const out = new Set<string>()
  for (const t of tools)
    if (names.has(t.name)) for (const p of Object.values(t.inputSchema?.properties ?? {})) for (const v of p.enum ?? []) if (typeof v === 'string' && TERMINAL.test(v)) out.add(v)
  return [...out]
}
