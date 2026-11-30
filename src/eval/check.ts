// `mcp-dev-studio check`: what the studio can tell about a server and its skills
// without running an agent. Free and instant, so an agent iterating with the studio
// can start from the same findings the UI shows, instead of rediscovering them from
// source (and missing whatever it doesn't think to open, like the project's skills).

import { lintSurface } from '../analysis/lint.js'
import { lintSkill, type SkillFile } from '../skills/skills.js'
import type { Introspection, Overrides } from '../types.js'
import type { Journey } from './journeys.js'

export interface CheckReport {
  server: { name: string; version: string; tools: number; hidden: string[] }
  /** Static problems with the tools agents see (hidden ones excluded). */
  tools: { severity: 'error' | 'warn' | 'info'; tools: string[]; title: string; detail: string; fix: string }[]
  skills: {
    id: string
    name: string
    description: string
    issues: { severity: 'error' | 'warn' | 'info'; line?: number; message: string; fix?: string }[]
    /** Tests that check this skill loads (expectSkills) or stays out (forbidSkills). */
    tests: { shouldLoad: number; shouldNotLoad: number }
  }[]
  skillsDir: string
  tests: { total: number; dir: string }
  /** Things no test covers yet, in plain words. */
  gaps: string[]
}

export function checkReport(p: { surface: Introspection; overrides: Overrides; skills: SkillFile[]; skillsDir: string; journeys: Journey[]; testsDir: string }): CheckReport {
  const { surface, overrides, journeys } = p
  const hidden = surface.tools.filter((t) => overrides[t.name]?.hidden).map((t) => t.name)
  const skills = p.skills.map((s) => {
    const shouldLoad = journeys.filter((j) => j.assertions.expectSkills?.includes(s.name)).length
    const shouldNotLoad = journeys.filter((j) => j.assertions.forbidSkills?.includes(s.name)).length
    return { id: s.id, name: s.name, description: s.description, issues: lintSkill(s.content, surface, overrides).issues, tests: { shouldLoad, shouldNotLoad } }
  })
  const gaps: string[] = []
  for (const s of skills) {
    if (!s.tests.shouldLoad) gaps.push(`No test checks that skill "${s.name}" loads when it should (expectSkills).`)
    if (!s.tests.shouldNotLoad) gaps.push(`No test checks that skill "${s.name}" stays out when it shouldn't load (forbidSkills).`)
  }
  if (!journeys.length) gaps.push('No tests yet.')
  return {
    server: { name: surface.server.name, version: surface.server.version, tools: surface.tools.length - hidden.length, hidden },
    tools: lintSurface(surface, overrides).map(({ severity, tools, title, detail, fix }) => ({ severity, tools, title, detail, fix })),
    skills,
    skillsDir: p.skillsDir,
    tests: { total: journeys.length, dir: p.testsDir },
    gaps,
  }
}

export function printCheck(r: CheckReport, rel: (path: string) => string = (x) => x) {
  const tty = process.stdout.isTTY && !process.env.NO_COLOR
  const dim = (s: string) => (tty ? `\x1b[2m${s}\x1b[22m` : s)
  const mark = (sev: string) => (sev === 'error' ? '✗' : sev === 'warn' ? '!' : '·')
  const out: string[] = []
  out.push(`\n  ${r.server.name} ${dim(`v${r.server.version} · ${r.server.tools} tools${r.server.hidden.length ? ` (${r.server.hidden.length} hidden)` : ''}`)}\n`)
  out.push(`  Tools${r.tools.length ? '' : dim('  nothing found')}`)
  // Short details (like which params lack a description) fit on the line; long ones are in --json.
  for (const i of r.tools) out.push(`    ${mark(i.severity)} ${i.title}${i.detail.length <= 60 ? dim(`: ${i.detail}`) : ''}`)
  out.push(`\n  Skills ${dim(`in ${rel(r.skillsDir)}`)}${r.skills.length ? '' : dim('  none')}`)
  for (const s of r.skills) {
    out.push(`    ${s.name} ${dim(`· ${s.tests.shouldLoad} should-load, ${s.tests.shouldNotLoad} shouldn't-load test${s.tests.shouldNotLoad === 1 ? '' : 's'}`)}`)
    for (const i of s.issues) out.push(`      ${mark(i.severity)} ${i.line ? dim(`line ${i.line}: `) : ''}${i.message}`)
  }
  out.push(`\n  Tests ${dim(`${r.tests.total} in ${rel(r.tests.dir)}`)}`)
  for (const g of r.gaps) out.push(`    ${dim('–')} ${g}`)
  out.push('')
  console.log(out.join('\n'))
}
