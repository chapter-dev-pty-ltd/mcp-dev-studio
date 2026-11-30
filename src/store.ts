// Everything persistent lives in one folder as plain JSON / NDJSON: by default
// ~/.mcp-dev-studio/projects/<repo>-<id>/, so nothing lands in the repo. Tests can
// be shared with the team instead (<repo>/.mcp-dev-studio/tests, see testsDir).
//
//   settings.json      provider, model, effort, limits
//   server.json        the server this project connects to
//   secrets.json       API keys entered in the UI (gitignored)
//   overrides.json     tool-description overrides
//   journeys/*.json    saved journey tests
//   runs/*.json        sandbox + eval run transcripts (gitignored)
//   evals/latest.json  last `studio eval` results, the token-diff baseline
//   traffic/*.ndjson   recorded tools/call events, one file per day
//   samples.json       the last few responses per tool, for pre-filling test forms (gitignored)

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type { LiveRun, Overrides, Settings, Target, TrafficEvent } from './types.js'
import type { Sample } from './analysis/prefill.js'

const SAMPLES_PER_TOOL = 5
const SAMPLE_CHARS = 12_000

export const DEFAULT_SETTINGS: Settings = {
  host: 'claude-code',
  hostModel: '',
  codexModel: '',
  hostSetup: 'clean',
  maxBudgetUsd: 2,
  trials: 3,
  resetCommand: '',
  provider: 'anthropic',
  model: 'claude-opus-5-5',
  effort: 'medium',
  maxTurns: 20,
  systemPrompt: 'You are an agent operating a product through its MCP tools. Complete the user\'s request using the tools. Be concise.',
}

export interface Secrets {
  anthropicApiKey?: string
  openaiApiKey?: string
  /** Auth headers / env for saved servers, keyed by URL or command. */
  server?: Record<string, { headers?: Record<string, string>; env?: Record<string, string> }>
}

export interface SavedServer {
  name?: string
  target: Target
  /** For a local HTTP server: how to start it when it isn't running. */
  start?: { command: string; cwd: string }
}
type StoredServer = { name?: string; target: { kind: 'http'; url: string } | { kind: 'stdio'; command: string; cwd?: string }; start?: { command: string; cwd: string } }

/** A file name taken from a request (test slug, run id): letters, digits, '.', '_' and '-' only, so it can't climb out of its folder. */
export function safeName(name: string) {
  if (!/^[\w][\w.-]{0,199}$/.test(name) || name.includes('..')) throw Object.assign(new Error(`Not a valid name: ${JSON.stringify(name).slice(0, 60)}`), { status: 400 })
  return name
}

export class Store {
  constructor(readonly root: string) {
    this.testsDir = join(root, 'journeys')
    for (const d of ['', 'journeys', 'runs', 'evals', 'traffic']) mkdirSync(join(root, d), { recursive: true })
    const gi = join(root, '.gitignore')
    const want = ['secrets.json', 'runs/', 'traffic/', 'samples.json', 'starters.json', 'live/']
    const have = existsSync(gi) ? readFileSync(gi, 'utf8').split('\n') : []
    const missing = want.filter((l) => !have.includes(l))
    if (missing.length) appendFileSync(gi, (have.length && have.at(-1) !== '' ? '\n' : '') + missing.join('\n') + '\n')
  }

  private read<T>(file: string, fallback: T): T {
    try {
      return JSON.parse(readFileSync(join(this.root, file), 'utf8')) as T
    } catch {
      return fallback
    }
  }
  private write(file: string, value: unknown, mode?: number) {
    writeFileSync(join(this.root, file), JSON.stringify(value, null, 2) + '\n', mode ? { mode } : undefined)
  }

  settings(): Settings {
    return { ...DEFAULT_SETTINGS, ...this.read<Partial<Settings>>('settings.json', {}) }
  }
  saveSettings(patch: Partial<Settings>) {
    const next = { ...this.settings(), ...patch }
    this.write('settings.json', next)
    return next
  }

  secrets(): Secrets {
    return this.read('secrets.json', {})
  }
  saveSecrets(patch: Secrets) {
    const next = { ...this.secrets(), ...patch }
    for (const k of Object.keys(next) as (keyof typeof next)[]) if (!next[k]) delete next[k]
    this.write('secrets.json', next, 0o600)
  }

  /**
   * The server to connect to when `studio` runs with no flags. Paths are kept
   * relative to the project and header/env values go to secrets.json, so
   * server.json can be committed.
   */
  savedServer(): SavedServer | undefined {
    const s = this.read<StoredServer | undefined>('server.json', undefined)
    if (!s?.target) return undefined
    const project = dirname(this.root)
    const secret = this.secrets().server?.[s.target.kind === 'http' ? s.target.url : s.target.command] ?? {}
    const abs = (p?: string) => (p === undefined ? undefined : isAbsolute(p) ? p : resolve(project, p))
    const target: Target =
      s.target.kind === 'http'
        ? { kind: 'http', url: s.target.url, ...(secret.headers ? { headers: secret.headers } : {}) }
        : { kind: 'stdio', command: s.target.command, cwd: abs(s.target.cwd) ?? project, ...(secret.env ? { env: secret.env } : {}) }
    return { name: s.name, target, start: s.start ? { command: s.start.command, cwd: abs(s.start.cwd)! } : undefined }
  }
  saveServer(server: SavedServer) {
    const project = dirname(this.root)
    // Relative when inside the project (portable), absolute otherwise.
    const rel = (p: string) => {
      const r = relative(project, p)
      return r.startsWith('..') || isAbsolute(r) ? p : r || '.'
    }
    const t = server.target
    const stored: StoredServer = {
      name: server.name,
      target: t.kind === 'http' ? { kind: 'http', url: t.url } : { kind: 'stdio', command: t.command, cwd: rel(t.cwd ?? project) },
      ...(server.start ? { start: { command: server.start.command, cwd: rel(server.start.cwd) } } : {}),
    }
    this.write('server.json', stored)
    const key = t.kind === 'http' ? t.url : t.command
    const secret = t.kind === 'http' ? (t.headers && Object.keys(t.headers).length ? { headers: t.headers } : undefined) : t.env && Object.keys(t.env).length ? { env: t.env } : undefined
    const all = { ...this.secrets().server }
    if (secret) all[key] = secret
    else delete all[key]
    this.saveSecrets({ server: Object.keys(all).length ? all : undefined })
  }
  apiKey(provider: 'anthropic' | 'openai'): string | undefined {
    const s = this.secrets()
    return provider === 'anthropic' ? process.env.ANTHROPIC_API_KEY || s.anthropicApiKey : process.env.OPENAI_API_KEY || s.openaiApiKey
  }

  /** Progress of a run happening outside the UI. Written as it goes; the UI watches the folder. */
  writeLive(run: LiveRun) {
    mkdirSync(join(this.root, 'live'), { recursive: true })
    const file = join(this.root, 'live', `${safeName(run.id)}.json`)
    writeFileSync(`${file}.tmp`, JSON.stringify(run))
    renameSync(`${file}.tmp`, file)
  }
  /** Runs still going, or finished in the last 10 minutes. Older files are removed. */
  liveRuns(): LiveRun[] {
    const dir = join(this.root, 'live')
    if (!existsSync(dir)) return []
    const out: LiveRun[] = []
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
      const run = this.read<LiveRun | undefined>(join('live', f), undefined)
      const age = run ? Date.now() - Date.parse(run.updatedAt) : Infinity
      // A finished run lingers briefly; one that stopped updating for 30 minutes died.
      if (!run || (run.done && age > 10 * 60_000) || age > 30 * 60_000) rmSync(join(dir, f), { force: true })
      else out.push(run)
    }
    return out.sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  }

  /** Model-written first prompts for the Playground, keyed by the server's tool names. */
  starters(): { key: string; prompts: string[] } | undefined {
    return this.read('starters.json', undefined)
  }
  saveStarters(v: { key: string; prompts: string[] }) {
    this.write('starters.json', v)
  }

  overrides(): Overrides {
    return this.read('overrides.json', {})
  }
  saveOverrides(o: Overrides) {
    this.write('overrides.json', o)
  }

  // ── journeys ──
  /**
   * Where tests live: privately in the store, or in the repo (<repo>/.mcp-dev-studio/tests)
   * when they're shared with the team. Results and history always stay private.
   */
  testsDir: string
  get testsShared() {
    return this.testsDir !== join(this.root, 'journeys')
  }
  journeys<T>(): T[] {
    if (!existsSync(this.testsDir)) return []
    return readdirSync(this.testsDir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => {
        try {
          return JSON.parse(readFileSync(join(this.testsDir, f), 'utf8')) as T
        } catch {
          return null
        }
      })
      .filter((j): j is NonNullable<typeof j> => !!j) as T[]
  }
  saveJourney(slug: string, j: unknown) {
    mkdirSync(this.testsDir, { recursive: true })
    writeFileSync(join(this.testsDir, `${safeName(slug)}.json`), JSON.stringify(j, null, 2) + '\n')
  }
  deleteJourney(slug: string) {
    rmSync(join(this.testsDir, `${safeName(slug)}.json`), { force: true })
  }
  /** Move the tests to `dir` (sharing) or back into the private store (undefined). Files already there win. */
  moveTests(dir: string | undefined) {
    const to = dir ?? join(this.root, 'journeys')
    if (to === this.testsDir) return
    mkdirSync(to, { recursive: true })
    if (existsSync(this.testsDir)) {
      for (const f of readdirSync(this.testsDir).filter((x) => x.endsWith('.json'))) {
        if (!existsSync(join(to, f))) writeFileSync(join(to, f), readFileSync(join(this.testsDir, f)))
        rmSync(join(this.testsDir, f))
      }
    }
    this.testsDir = to
  }

  // ── runs ──
  saveRun(id: string, run: unknown) {
    this.write(join('runs', `${safeName(id)}.json`), run)
  }
  run<T>(id: string): T | undefined {
    return this.read<T | undefined>(join('runs', `${safeName(id)}.json`), undefined)
  }
  listRuns<T>(limit = 50): T[] {
    return readdirSync(join(this.root, 'runs'))
      .filter((f) => f.endsWith('.json'))
      .sort()
      .reverse()
      .slice(0, limit)
      .map((f) => this.read<T>(join('runs', f), null as T))
      .filter(Boolean)
  }

  // ── evals ──
  evalBaseline<T>(): T | undefined {
    return this.read<T | undefined>(join('evals', 'latest.json'), undefined)
  }
  /** Saves an eval run as an attempt; returns its id. */
  saveEval(result: object) {
    const id = new Date().toISOString().replace(/[:.]/g, '-')
    const withId = { ...result, id }
    this.write(join('evals', `${id}.json`), withId)
    this.write(join('evals', 'latest.json'), withId)
    return id
  }
  /** Every saved eval run, newest first. */
  attempts<T extends { id: string }>(limit = 200): T[] {
    return readdirSync(join(this.root, 'evals'))
      .filter((f) => f.endsWith('.json') && f !== 'latest.json')
      .sort()
      .reverse()
      .slice(0, limit)
      .map((f) => ({ ...this.read<T>(join('evals', f), {} as T), id: f.slice(0, -5) }))
  }
  attempt<T>(id: string): T | undefined {
    if (!/^[\w-]+$/.test(id)) return undefined
    return this.read<T | undefined>(join('evals', `${id}.json`), undefined)
  }

  lastJourneyResult<T>(slug: string): T | undefined {
    return this.read<T | undefined>(join('evals', 'tests', `${safeName(slug)}.json`), undefined)
  }
  saveJourneyResult(slug: string, result: unknown) {
    mkdirSync(join(this.root, 'evals', 'tests'), { recursive: true })
    this.write(join('evals', 'tests', `${safeName(slug)}.json`), result)
  }

  // ── traffic ──
  appendTraffic(events: TrafficEvent[]) {
    if (!events.length) return
    const samples = events.filter((e) => e.sample !== undefined && !e.isError)
    if (samples.length) this.addSamples(samples.map((e) => ({ tool: e.tool, at: e.ts, args: e.args, text: e.sample!, source: e.source })))
    events = events.map(({ sample: _, ...e }) => e)
    const byDay = new Map<string, string[]>()
    for (const e of events) {
      const day = e.ts.slice(0, 10)
      byDay.set(day, [...(byDay.get(day) ?? []), JSON.stringify(e)])
    }
    for (const [day, lines] of byDay) appendFileSync(join(this.root, 'traffic', `${day}.ndjson`), lines.join('\n') + '\n')
  }
  traffic(sinceDays = 30): TrafficEvent[] {
    const cutoff = new Date(Date.now() - sinceDays * 86400_000).toISOString().slice(0, 10)
    const out: TrafficEvent[] = []
    for (const f of readdirSync(join(this.root, 'traffic')).sort()) {
      if (!f.endsWith('.ndjson') || f.slice(0, 10) < cutoff) continue
      for (const line of readFileSync(join(this.root, 'traffic', f), 'utf8').split('\n')) {
        if (!line.trim()) continue
        try {
          out.push(JSON.parse(line) as TrafficEvent)
        } catch {
          /* torn write: skip */
        }
      }
    }
    return out
  }
  // ── response samples ──
  samples(): Sample[] {
    return Object.values(this.read<Record<string, Sample[]>>('samples.json', {})).flat()
  }
  addSamples(list: Sample[]) {
    const all = this.read<Record<string, Sample[]>>('samples.json', {})
    for (const s of list) {
      const key = JSON.stringify(s.args ?? {})
      const prev = (all[s.tool] ?? []).filter((x) => JSON.stringify(x.args ?? {}) !== key)
      all[s.tool] = [{ ...s, text: s.text.slice(0, SAMPLE_CHARS) }, ...prev].slice(0, SAMPLES_PER_TOOL)
    }
    this.write('samples.json', all)
  }

  clearTraffic(source?: TrafficEvent['source']) {
    const dir = join(this.root, 'traffic')
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.ndjson')) continue
      if (!source) {
        rmSync(join(dir, f))
        rmSync(join(this.root, 'samples.json'), { force: true })
        continue
      }
      const kept = readFileSync(join(dir, f), 'utf8')
        .split('\n')
        .filter((l) => l.trim() && !l.includes(`"source":"${source}"`))
      if (kept.length) writeFileSync(join(dir, f), kept.join('\n') + '\n')
      else rmSync(join(dir, f))
    }
  }
}
