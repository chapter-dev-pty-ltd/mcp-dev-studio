// `mcp-dev-studio eval`: run saved tests in real agents, N runs each, and print how
// often the agent reached for your server, loaded the skill, and passed.
//
// Every run is saved as an attempt (.mcp-dev-studio/evals/<time>.json) with a
// snapshot of the skills and tool descriptions it tested, so the next run can
// say what changed and whether it helped. Built for a person reading a table,
// and for an agent iterating with --json. Exits 1 when a test fails.

import type { McpConnection } from '../mcp/connection.js'
import type { Store } from '../store.js'
import type { SkillStore } from '../skills/skills.js'
import { runJourney, type Journey, type JourneyResult } from './journeys.js'
import { detectHosts } from '../hosts/index.js'
import { attemptResult, changesBetween, movement, runDigest, snapshotOf, type Attempt } from './attempts.js'
import type { HostId, LiveRun } from '../types.js'
import type { RunEvent } from '../agent/runner.js'

const tty = process.stdout.isTTY && !process.env.NO_COLOR
const c = (code: number) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s)
const green = c(32), red = c(31), dim = c(2), bold = c(1), yellow = c(33)
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '')
const pad = (s: string, n: number, right = false) => {
  const len = strip(s).length
  return len >= n ? s : right ? ' '.repeat(n - len) + s : s + ' '.repeat(n - len)
}
const rate = (k: number, n: number) => (k === n ? green : k === 0 ? red : yellow)(`${k}/${n}`)

export interface EvalOptions {
  conn: McpConnection
  store: Store
  skills?: SkillStore
  /** Only tests whose slug or name contains this. */
  filter?: string
  /** Only tests that failed in this host's last attempt. */
  failed?: boolean
  json?: boolean
  trials?: number
  /** One host, or several: each gets its own attempt. */
  hosts?: HostId[]
  note?: string
}

export async function runEvalCli(opts: EvalOptions) {
  const all = opts.store.journeys<Journey>()
  const settings = opts.store.settings()
  const detected = await detectHosts(opts.store)
  const wanted = opts.hosts?.length ? opts.hosts : [settings.host]
  const hosts = []
  for (const id of wanted) {
    let h = detected.find((x) => x.id === id)
    if (!h) {
      console.error(`Unknown host "${id}". Use claude-code, codex or api.`)
      return 2
    }
    // No host named: use the saved one, or whichever agent is installed if that one isn't.
    if (!h.available && !opts.hosts?.length) h = detected.find((x) => x.id !== 'api' && x.available) ?? h
    if (!h.available) {
      console.error(`${h.label} isn't available: ${h.detail}${h.fix ? `\n  ${h.fix}` : ''}`)
      return 2
    }
    hosts.push(h)
  }

  const out: unknown[] = []
  let failedAny = false
  for (const host of hosts) {
    const previous = opts.store.attempts<Attempt>().find((a) => a.hostId === host.id)
    let journeys = opts.filter ? all.filter((j) => j.slug.includes(opts.filter!) || j.name.toLowerCase().includes(opts.filter!.toLowerCase())) : all
    if (opts.failed) {
      const failing = new Set(previous?.results.filter((r) => !r.pass).map((r) => r.slug) ?? [])
      journeys = journeys.filter((j) => failing.has(j.slug))
    }
    if (!journeys.length) {
      const why = opts.failed ? `Nothing failed in the last ${host.label} attempt.` : all.length ? `No tests match "${opts.filter}".` : `No tests in ${opts.store.root}/journeys. Save one from the Playground, or write one (see \`mcp-dev-studio skill\`).`
      if (opts.json) out.push({ host: host.id, skipped: why })
      else console.error(why)
      if (!opts.failed) return 2
      continue
    }
    const { attempt, results, code } = await runOne(opts, host, journeys, previous)
    if (code) failedAny = true
    if (opts.json) {
      const changes = changesBetween(previous?.snapshot, attempt.snapshot)
      out.push({
        attempt: { id: attempt.id, at: attempt.at, note: attempt.note, host: attempt.host, passed: attempt.results.filter((r) => r.pass).length, total: attempt.results.length },
        sinceLastAttempt: previous
          ? { attempt: previous.id, note: previous.note, changed: { skills: changes.skills.map((s) => s.id), tools: changes.tools.map((t) => t.name) }, tests: movement(previous, attempt) }
          : null,
        tests: attempt.results.map((r, i) => {
          // Up to two failed runs, summarised, so the reason is visible without opening a transcript.
          const failedRuns = (results[i]?.trials ?? []).filter((t) => !t.pass).slice(0, 2).map((t) => ({ transcript: `${opts.store.root}/runs/${t.runId}.json`, ...runDigest(t) }))
          return { slug: r.slug, name: r.name, pass: r.pass, rates: r.rates, failures: r.failures, error: r.error, ...(failedRuns.length ? { failedRuns } : {}), transcripts: r.runIds.map((id) => `${opts.store.root}/runs/${id}.json`) }
        }),
      })
    }
  }
  if (opts.json) console.log(JSON.stringify(out.length === 1 ? out[0] : out, null, 2))
  return failedAny ? 1 : 0
}

/**
 * Every test's last result, read from disk: no agents run, nothing spent. The same
 * shape `eval --json` prints per test, so an agent handed failing tests can see why
 * before deciding what to change, and only pay for the rerun.
 */
export function lastResults(store: Store, opts: { filter?: string; failed?: boolean } = {}) {
  const all = store.journeys<Journey>()
  const journeys = opts.filter ? all.filter((j) => j.slug.includes(opts.filter!) || j.name.toLowerCase().includes(opts.filter!.toLowerCase())) : all
  const tests = journeys.map((j) => {
    const last = store.lastJourneyResult<JourneyResult & { at?: string }>(j.slug)
    if (!last) return { slug: j.slug, name: j.name, notRun: true as const }
    const r = attemptResult(last)
    // The saved result drops events to stay small; each run's transcript still has them.
    const failedRuns = last.trials
      .filter((t) => !t.pass)
      .slice(0, 2)
      .map((t) => ({ transcript: `${store.root}/runs/${t.runId}.json`, ...runDigest({ ...t, events: store.run<{ events?: RunEvent[] }>(t.runId)?.events }) }))
    return { slug: r.slug, name: r.name, at: last.at, pass: r.pass, rates: r.rates, failures: r.failures, ...(r.error ? { error: r.error } : {}), ...(failedRuns.length ? { failedRuns } : {}), transcripts: r.runIds.map((id) => `${store.root}/runs/${id}.json`) }
  })
  return opts.failed ? tests.filter((t) => !('notRun' in t) && !t.pass) : tests
}

/** `eval --last`: print what lastResults found. Exits 1 when a test is failing, 2 when there are no tests. */
export function lastResultsCli(store: Store, opts: { filter?: string; failed?: boolean; json?: boolean }) {
  const all = store.journeys<Journey>()
  const tests = lastResults(store, opts)
  const failing = lastResults(store, { filter: opts.filter, failed: true }).length
  if (opts.json) console.log(JSON.stringify({ last: true, note: 'Last saved results; no agents were run.', tests }, null, 2))
  else if (!all.length) console.error(`No tests in ${store.root}/journeys.`)
  else if (!tests.length) console.log(opts.failed ? 'Nothing is failing in the last results.' : `No tests match "${opts.filter}".`)
  else {
    console.log(`\n${bold('mcp-dev-studio eval --last')}  ${dim('last saved results · no agents run')}\n`)
    for (const t of tests) {
      if ('notRun' in t) {
        console.log(`  ${dim('—   ')}  ${t.name}  ${dim('not run yet')}`)
        continue
      }
      const top = t.failures[0]
      console.log(`  ${t.pass ? green('PASS') : red('FAIL')}  ${t.name}  ${rate(t.rates.passed, t.rates.total)}${t.at ? dim(`  ${t.at.slice(0, 16).replace('T', ' ')}`) : ''}`)
      if (t.error) console.log(`        ${red(t.error)}`)
      else if (top) console.log(`        ${yellow(truncate(`${top.check}: ${top.detail}`, 160))}`)
      for (const f of t.failedRuns?.slice(0, 1) ?? []) console.log(`        ${dim(f.transcript)}`)
    }
    console.log('')
  }
  return all.length ? (failing ? 1 : 0) : 2
}

async function runOne(opts: EvalOptions, host: { id: HostId; label: string }, journeys: Journey[], previous: Attempt | undefined) {
  const settings = opts.store.settings()
  const modelOf = (id: HostId) => (id === 'codex' ? settings.codexModel : id === 'claude-code' ? settings.hostModel : settings.model)
  const prevTokens = new Map(previous?.results.filter((r) => !r.error && r.summary.totalTokens > 0).map((r) => [r.slug, r]) ?? [])
  const server = opts.conn.surface?.server.name ?? 'server'
  const hostLabel = `${host.label}${modelOf(host.id) ? ` ${modelOf(host.id)}` : ''}`
  if (!opts.json) console.log(`\n${bold('mcp-dev-studio eval')}  ${dim(`${server} in ${hostLabel} · ${journeys.length} test${journeys.length > 1 ? 's' : ''} × ${opts.trials ?? settings.trials} runs${opts.note ? ` · ${opts.note}` : ''}`)}\n`)
  // What this attempt tests, captured before running so mid-run edits don't blur it.
  const snapshot = snapshotOf(opts.conn.surface, opts.skills?.list() ?? [], opts.store.overrides())

  // An open studio follows this run live (Tests page), via .mcp-dev-studio/live/.
  const trials = opts.trials ?? settings.trials
  const now = () => new Date().toISOString()
  const live: LiveRun = {
    id: `${now().replace(/[:.]/g, '-')}-${process.pid}-${host.id}`,
    source: process.env.CI ? 'ci' : 'cli',
    host: host.label,
    startedAt: now(),
    updatedAt: now(),
    done: false,
    tests: journeys.map((j) => ({ slug: j.slug, name: j.name, total: j.trials ?? trials, trials: [], state: 'waiting' })),
  }
  const publish = () => {
    live.updatedAt = now()
    try {
      opts.store.writeLive(live)
    } catch {
      /* the run matters more than the live view */
    }
  }
  publish()

  const results = []
  for (const [i, j] of journeys.entries()) {
    if (!opts.json) process.stdout.write(dim(`  ${j.name} `))
    const lt = live.tests[i]!
    lt.state = 'running'
    publish()
    const r = await runJourney(j, {
      conn: opts.conn,
      store: opts.store,
      skills: opts.skills,
      trials: opts.trials,
      host: host.id,
      onTrial: (t) => {
        if (!opts.json) process.stdout.write(t.pass ? green('●') : red('●'))
        lt.trials.push(t.pass)
        publish()
      },
    })
    Object.assign(lt, { state: 'done', pass: r.pass, total: r.trials.length, ...(r.error ? { error: r.error } : {}) })
    publish()
    results.push(r)
    // Same record the UI writes, so CLI runs show up on the Tests page.
    opts.store.saveJourneyResult(j.slug, { ...r, trials: r.trials.map((t) => ({ ...t, events: undefined })), at: now() })
    if (!opts.json) process.stdout.write(dim(` ${(r.durationMs / 1000).toFixed(0)}s\n`))
  }

  const attempt: Attempt = {
    id: '',
    at: now(),
    ...(opts.note ? { note: opts.note } : {}),
    source: process.env.CI ? 'ci' : 'cli',
    server: `${server}@${opts.conn.surface?.server.version}`,
    host: hostLabel,
    hostId: host.id,
    ...(opts.filter || opts.failed ? { filter: [opts.filter, opts.failed && 'failed'].filter(Boolean).join(' ') } : {}),
    results: results.map(attemptResult),
    snapshot,
  }
  attempt.id = opts.store.saveEval(attempt)
  live.done = true
  publish()

  if (!opts.json) printTable(attempt, previous, prevTokens, server)
  return { attempt, results, code: results.every((r) => r.pass) ? 0 : 1 }
}

function printTable(attempt: Attempt, previous: Attempt | undefined, prevTokens: Map<string, Attempt['results'][number]>, server: string) {
  const head = ['', 'Test', `Used ${server}`, 'Skill', 'Passed', 'Tokens/run', 'Δ', 'Cost', 'Most common failure']
  const rows = attempt.results.map((r) => {
    const p = prevTokens.get(r.slug)
    const delta = p ? r.summary.totalTokens - p.summary.totalTokens : undefined
    const deltaStr = delta === undefined ? dim('new') : delta === 0 ? dim('±0') : (delta > 0 ? red : green)(`${delta > 0 ? '+' : ''}${Math.round((delta / p!.summary.totalTokens) * 100)}%`)
    const top = r.failures[0]
    const failed = r.error ? red(r.error) : top ? yellow(truncate(`${top.check}: ${top.detail}`, 70)) : dim('—')
    const skill = r.rates.skillLoaded !== undefined ? rate(r.rates.skillLoaded, r.rates.total) : r.rates.skillAvoided !== undefined ? `${rate(r.rates.skillAvoided, r.rates.total)} ${dim('skipped')}` : dim('—')
    return [r.pass ? green('PASS') : red('FAIL'), truncate(r.name, 48), rate(r.rates.usedServer, r.rates.total), skill, rate(r.rates.passed, r.rates.total), r.summary.totalTokens.toLocaleString(), deltaStr, usd(r.costUsd), failed]
  })
  const widths = head.map((h, i) => Math.max(strip(h).length, ...rows.map((r) => strip(r[i]!).length)))
  const line = (cells: string[]) => '  ' + cells.map((cell, i) => pad(cell, widths[i]!, i >= 2 && i <= 7)).join('  ')
  console.log('\n' + dim(line(head)))
  for (const r of rows) console.log(line(r))
  const passed = attempt.results.filter((r) => r.pass).length
  const cost = attempt.results.reduce((a, r) => a + r.costUsd, 0)
  const moved = movement(previous, attempt).filter((m) => m.change === 'fixed' || m.change === 'broke')
  console.log(`\n  ${(passed === attempt.results.length ? green : red)(`${passed}/${attempt.results.length} tests passed`)}  ${dim(`· ${usd(cost)} spent · attempt ${attempt.id}`)}`)
  for (const m of moved) console.log(`  ${m.change === 'fixed' ? green('fixed') : red('broke')} ${m.name} ${dim(`(${m.was} → ${m.now})`)}`)
  console.log('')
}

const usd = (x: number) => (x < 0.1 ? `$${x.toFixed(3)}` : `$${x.toFixed(2)}`)
const truncate = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s)
