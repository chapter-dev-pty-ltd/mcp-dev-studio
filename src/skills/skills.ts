// SKILL.md files on disk: browse, edit, lint against the live tool list, and
// generate a starter playbook from the surface analysis.
//
// Layouts supported: <dir>/<name>/SKILL.md (the standard) and <dir>/<name>.md.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, relative, resolve, sep } from 'node:path'
import YAML from 'yaml'
import type { Introspection, Overrides } from '../types.js'
import { estimateTokens } from '../analysis/tokens.js'
import type { ProductMap } from '../analysis/surface.js'
import type { LintIssue } from '../analysis/lint.js'
import type { Provider } from '../agent/providers.js'

export interface SkillFile {
  id: string // path relative to the skills dir
  name: string
  description: string
  content: string
  path: string
  mtime: string
}

export interface SkillLint {
  severity: 'error' | 'warn' | 'info'
  line?: number
  message: string
  fix?: string
}

export class SkillStore {
  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true })
  }

  list(): SkillFile[] {
    const out: SkillFile[] = []
    for (const entry of readdirSync(this.dir)) {
      // The studio's own loop skill (`mcp-dev-studio skill`) is a tool for the agent, not a skill under test.
      if (entry === 'mcp-dev-studio' || /^readme\.md$/i.test(entry)) continue
      const p = join(this.dir, entry)
      const st = statSync(p)
      if (st.isDirectory() && existsSync(join(p, 'SKILL.md'))) out.push(this.load(join(entry, 'SKILL.md')))
      else if (st.isFile() && entry.toLowerCase().endsWith('.md')) out.push(this.load(entry))
    }
    return out.sort((a, b) => a.name.localeCompare(b.name))
  }

  private safe(id: string) {
    const p = resolve(this.dir, id)
    if (!p.startsWith(resolve(this.dir) + sep)) throw new Error('Path escapes the skills directory')
    return p
  }

  load(id: string): SkillFile {
    const path = this.safe(id)
    const content = readFileSync(path, 'utf8')
    const fm = parseFrontmatter(content).data
    return {
      id,
      name: String(fm.name ?? (basename(id).toLowerCase() === 'skill.md' ? basename(join(id, '..')) : basename(id, '.md'))),
      description: String(fm.description ?? ''),
      content,
      path: relative(process.cwd(), path) || path,
      mtime: statSync(path).mtime.toISOString(),
    }
  }

  save(id: string, content: string) {
    const path = this.safe(id)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, content)
    return this.load(id)
  }

  create(name: string, content: string) {
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'new-skill'
    const id = join(slug, 'SKILL.md')
    if (existsSync(this.safe(id))) throw new Error(`Skill ${slug} already exists`)
    return this.save(id, content)
  }
}

export function parseFrontmatter(content: string): { data: Record<string, unknown>; body: string; bodyLine: number; error?: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(content)
  if (!m) return { data: {}, body: content, bodyLine: 1 }
  try {
    const data = (YAML.parse(m[1]!) ?? {}) as Record<string, unknown>
    return { data, body: content.slice(m[0].length), bodyLine: m[0].split('\n').length }
  } catch (e) {
    return { data: {}, body: content.slice(m[0].length), bodyLine: m[0].split('\n').length, error: (e as Error).message }
  }
}

function levenshtein(a: string, b: string) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)])
  for (let j = 1; j <= b.length; j++) d[0]![j] = j
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
  return d[a.length]![b.length]!
}

/** Lint one skill against the connected server's tools. */
export function lintSkill(content: string, surface: Introspection | undefined, overrides: Overrides = {}) {
  const issues: SkillLint[] = []
  const fm = parseFrontmatter(content)
  if (fm.error) issues.push({ severity: 'error', line: 1, message: `Frontmatter YAML: ${fm.error}` })
  if (!content.startsWith('---')) issues.push({ severity: 'error', line: 1, message: 'Missing YAML frontmatter (name, description)', fix: 'Start with ---\\nname: …\\ndescription: …\\n---' })
  const name = fm.data.name
  const description = fm.data.description
  if (content.startsWith('---')) {
    const descLine = content.split('\n').findIndex((l) => /^description\s*:/.test(l)) + 1 || 2
    if (!name) issues.push({ severity: 'error', line: 2, message: 'Frontmatter is missing `name`' })
    else if (!/^[a-z0-9-]{1,64}$/.test(String(name))) issues.push({ severity: 'warn', line: 2, message: '`name` should be lowercase letters, digits and hyphens, ≤64 chars' })
    if (!description) issues.push({ severity: 'warn', line: descLine, message: 'No description. Claude chooses skills from their name and description, so this one only loads when a request happens to echo its name', fix: 'Say what it does and when to use it, in the words a user would use.' })
    else if (String(description).length > 1024) issues.push({ severity: 'warn', line: descLine, message: `description is ${String(description).length} chars (max 1024)` })
    else if (String(description).length < 40) issues.push({ severity: 'warn', line: descLine, message: 'description is too short to say when the skill applies', fix: 'Say what it does and when to use it.' })
  }

  const tools = (surface?.tools ?? []).filter((t) => !overrides[t.name]?.hidden).map((t) => t.name)
  const toolSet = new Set(tools)
  // Everything the server itself names (params, enum values, words in descriptions): a skill
  // mentioning one of these is talking about the server, not inventing a tool.
  const vocabulary = new Set(JSON.stringify((surface?.tools ?? []).map((t) => [t.inputSchema, t.description, t.outputSchema])).match(/[a-z][a-z0-9]*(?:_[a-z0-9]+)+/g) ?? [])
  const referenced = new Map<string, number>()
  const unknown: { name: string; line: number }[] = []
  const lines = content.split('\n')
  lines.forEach((text, i) => {
    // Backticked identifiers and bare snake_case words that look like tool names.
    const candidates = new Set<string>()
    for (const m of text.matchAll(/`([a-zA-Z][\w.-]{2,63})(?:\(\))?`/g)) candidates.add(m[1]!)
    // Backticked and used the way a tool is: "call `x`", "mark it with `x`", "`x()`".
    const used = new Set([...text.matchAll(/(?:\b(?:call|calls|calling|use|uses|using|run|invoke|with|via|then)\s+(?:the\s+)?`([a-z][\w]{2,63})`|`([a-z][\w]{2,63})\(\)`)/gi)].map((m) => (m[1] ?? m[2])!))
    for (const m of text.matchAll(/\b([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\b/g)) candidates.add(m[1]!)
    // Called a tool outright ("the `find` tool"), so a one-word name counts too.
    const named = new Set([...text.matchAll(/`([a-zA-Z][\w.-]{1,63})`\s+tools?\b/g)].map((m) => m[1]!))
    for (const c of named) candidates.add(c)
    for (const c of candidates) {
      if (toolSet.has(c)) referenced.set(c, (referenced.get(c) ?? 0) + 1)
      else if (
        named.has(c) ||
        // Used like a tool, shaped like a tool name, no digits (ids like `inv_9001`), and not something the server names.
        (used.has(c) && /^[a-z][a-z]*(?:_[a-z]+)+$/.test(c) && !vocabulary.has(c)) ||
        // Bare words in prose: only when they read as an action, since prose names fields too.
        (/_/.test(c) && /^(get|list|create|update|delete|find|search|send|cancel|add|remove|set|fetch|run|preview|email|refund|void|archive|query)[_a-z]/.test(c))
      )
        unknown.push({ name: c, line: i + 1 })
    }
  })
  if (surface) {
    for (const u of unknown) {
      const best = tools.map((t) => ({ t, d: levenshtein(u.name, t) })).sort((a, b) => a.d - b.d)[0]
      issues.push({
        severity: 'error',
        line: u.line,
        message: `\`${u.name}\` is not a tool on ${surface.server.name}`,
        fix: best && best.d <= Math.max(3, u.name.length / 3) ? `Did you mean \`${best.t}\`?` : 'Remove it, or add the tool to the server.',
      })
    }
  }
  const body = fm.body
  const tokens = { description: estimateTokens(String(description ?? '')), body: estimateTokens(body) }
  if (tokens.body > 5000) issues.push({ severity: 'warn', message: `Body is ~${tokens.body} tokens; split reference material into separate files the skill links to.` })
  return {
    issues,
    referenced: [...referenced.keys()],
    unreferenced: surface ? tools.filter((t) => !referenced.has(t)) : [],
    tokens,
  }
}

/** A deterministic first draft from the product map; optionally tightened by a model. */
export function draftSkill(surface: Introspection, map: ProductMap, lint: LintIssue[]): string {
  const name = surface.server.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')
  const entities = map.entities.filter((e) => e.entity !== 'general' && Object.keys(e.tools).length)
  const lines: string[] = [
    '---',
    `name: ${name}-playbook`,
    `description: How to operate ${surface.server.name} through its MCP tools — ${entities.map((e) => e.entity + 's').join(', ')}. Use when the user asks to look up, create or change ${entities.map((e) => e.entity + 's').slice(0, 3).join(' or ')}.`,
    '---',
    '',
    `# ${surface.server.name} playbook`,
    '',
  ]
  if (surface.server.instructions) lines.push(surface.server.instructions, '')
  lines.push('## Workflows', '')
  for (const j of map.journeys.filter((j) => j.completable)) {
    lines.push(`**${j.name}**: ${j.steps.map((s) => `\`${s.tool}\``).join(' → ')}`)
  }
  lines.push('', '## Choosing between overlapping tools', '')
  const collisions = lint.filter((i) => i.kind === 'collision')
  if (!collisions.length) lines.push('No overlapping tools detected.')
  for (const c of collisions) lines.push(`- \`${c.tools[0]}\` vs \`${c.tools[1]}\`: ${pickRule(c.tools[0]!, c.tools[1]!, surface)}`)
  const bloated = lint.filter((i) => i.kind === 'bloated_result')
  if (bloated.length) lines.push('', '## Keep context small', '', ...bloated.map((b) => `- \`${b.tools[0]}\` returns a very large payload. Call it only when you need fields the list/search tools don't return.`))
  lines.push('', "## What you can't do", '')
  const gaps = map.gaps.filter((g) => g.severity === 'high')
  if (!gaps.length) lines.push('No dead ends detected.')
  for (const g of gaps) lines.push(`- ${g.title}: ${g.detail.split(/(?<=\.)\s/)[0]} Tell the user plainly instead of improvising a workaround.`)
  lines.push('', '## Errors', '', '- Read error text before retrying. Retry once with corrected arguments; if the same tool fails twice, stop and report what failed.')
  return lines.join('\n') + '\n'
}

function pickRule(a: string, b: string, surface: Introspection) {
  const da = surface.tools.find((t) => t.name === a)?.description ?? ''
  const db = surface.tools.find((t) => t.name === b)?.description ?? ''
  const ta = estimateTokens(da), tb = estimateTokens(db)
  if (/email|name|query/i.test(JSON.stringify(surface.tools.find((t) => t.name === a)?.inputSchema))) return `use \`${a}\` for a specific name/email; \`${b}\` for browsing or filtering.`
  return ta <= tb ? `prefer \`${a}\`; use \`${b}\` only when \`${a}\` can't do it.` : `prefer \`${b}\`; use \`${a}\` only when \`${b}\` can't do it.`
}

export async function polishSkill(provider: Provider, model: string, draft: string, surface: Introspection) {
  const tools = surface.tools.map((t) => `- ${t.name}: ${t.description ?? ''}`.slice(0, 400)).join('\n')
  const text = await provider.text({
    model,
    system: 'You write SKILL.md files: concise operational playbooks that teach an AI agent how to compose a set of MCP tools. Output only the file, starting with the YAML frontmatter.',
    prompt: `Tools on the server:\n${tools}\n\nDraft playbook generated from static analysis:\n\n${draft}\n\nRewrite it into a tight SKILL.md (under 400 words). Keep the frontmatter name. Keep every tool name exactly as written; never mention a tool that is not in the list. Keep the "what you can't do" section. Prefer short imperative rules over prose.`,
  })
  const start = text.indexOf('---')
  return start >= 0 ? text.slice(start).trim() + '\n' : draft
}
