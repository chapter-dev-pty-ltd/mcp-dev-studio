// studio — local dev studio for an Agent Surface (MCP server + Skills).
//
//   studio                                 finds this folder's server, or asks in the browser
//   studio demo                            built-in messy SaaS server
//   studio "node ./server.js"              spawn a local stdio server
//   studio http://localhost:3001/mcp       Streamable HTTP (falls back to SSE)
//   studio check [target]                  static findings + untested skills, no agent runs
//   studio eval [target] [--journey x]     run saved journeys headlessly
//   studio proxy --stdio "node server.js"  record real client usage

import { parseArgs } from 'node:util'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { delimiter, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { splitCommand } from './mcp/connection.js'
import { createApp } from './server/app.js'
import { listenFrom } from './server/listen.js'
import { lastResultsCli, runEvalCli } from './eval/cli.js'
import { checkReport, printCheck } from './eval/check.js'
import type { Journey } from './eval/journeys.js'
import { fileSink, httpSink, recordingPipe } from './analytics/recorder.js'
import { DEMO_ENTRY, Workspace, type OpenChoice } from './workspace.js'
import { autoPick, discover } from './discover.js'
import { detectClaudeCode } from './hosts/claude-code.js'
import { detectCodex } from './hosts/codex.js'
import { SKILL_DIRS, loopSkill, outdatedSkills } from './agent/loop-skill.js'
import type { HostId, Overrides, Target, TrafficEvent } from './types.js'

const here = dirname(fileURLToPath(import.meta.url))
const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')) as { version: string }

const HELP = `mcp-dev-studio ${pkg.version} — design, test and iterate on an Agent Surface (MCP + Skills)

Usage (run with npx @chapterdev/mcp-dev-studio …)
  mcp-dev-studio                               Open on this folder's server (finds it, or asks)
  mcp-dev-studio "node server.js"              A stdio server
  mcp-dev-studio http://localhost:3001/mcp     An HTTP server (Streamable HTTP, falls back to SSE)
  mcp-dev-studio demo                          Built-in messy SaaS MCP server
  mcp-dev-studio open                          Open the studio for this folder (start it if needed)
  mcp-dev-studio check                         What's weak in your tools and skills, and what no test covers (no agent runs)
  mcp-dev-studio eval [--journey <name>]       Run saved tests in real agents, print pass rates
  mcp-dev-studio setup                         Teach Claude Code / Codex here to iterate with the studio
  mcp-dev-studio proxy --stdio "<cmd>" | --url Transparent MCP proxy that records usage
  mcp-dev-studio demo-server                   Run the demo server over stdio

Options
  --skills <dir>        SKILL.md folder to co-edit (default skills/, .claude/skills or .agents/skills)
  --store <dir>         Data dir (default ~/.mcp-dev-studio/projects/<repo>)
  --cwd <dir>           Working directory for --stdio
  --header "K: V"       HTTP header for --url (repeatable)
  --token-file <path>   Read a bearer token for --url from a file (keeps it out of ps)
  --watch <path>        Restart the server when this path changes (repeatable)
  --port <n>            UI port (default 4300)
  --no-open             Don't open the browser
  --json                (eval, check) machine-readable output
  --ingest <url>        (proxy) send events to a running studio instead of disk
  --samples             (proxy) keep response text locally, so test forms pre-fill real values
  --trials <n>          (eval) runs per test (default from settings, 3)
  --host <ids>          (eval) claude-code, codex or api; comma-separate to run each (default from settings)
  --failed              (eval) only the tests that failed in the last attempt
  --last                (eval) the last results, read from disk: no agents run, nothing spent
  --note <text>         (eval) say what this attempt changed; shown in the studio's history

Keys: ANTHROPIC_API_KEY / OPENAI_API_KEY, or Settings in the UI.`

async function main() {
  const argv = process.argv.slice(2)
  const COMMANDS = ['serve', 'eval', 'check', 'proxy', 'demo-server', 'skill', 'setup', 'open']
  const command = argv[0] && COMMANDS.includes(argv[0]) ? argv.shift()! : 'serve'
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      demo: { type: 'boolean' },
      stdio: { type: 'string' },
      url: { type: 'string' },
      skills: { type: 'string' },
      store: { type: 'string' },
      cwd: { type: 'string' },
      header: { type: 'string', multiple: true },
      'token-file': { type: 'string' },
      watch: { type: 'string', multiple: true },
      port: { type: 'string' },
      'no-open': { type: 'boolean' },
      journey: { type: 'string' },
      json: { type: 'boolean' },
      ingest: { type: 'string' },
      session: { type: 'string' },
      samples: { type: 'boolean' },
      source: { type: 'string' },
      overrides: { type: 'string' },
      trials: { type: 'string' },
      host: { type: 'string' },
      note: { type: 'string' },
      failed: { type: 'boolean' },
      last: { type: 'boolean' },
      print: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
    strict: true,
    allowPositionals: true,
  })
  if (values.help) return console.log(HELP)
  if (values.version) return console.log(pkg.version)

  if (command === 'demo-server') {
    await import('./demo/stdio.js')
    return
  }
  if (!['serve', 'eval', 'check', 'proxy', 'skill', 'setup', 'open'].includes(command)) {
    console.error(`Unknown command "${command}".\n\n${HELP}`)
    process.exit(2)
  }

  // ── which server ──
  // Flags or a bare argument win; then .mcp-dev-studio/server.json; then whatever the project declares.
  const project = process.cwd()
  const demo = !!values.demo || positionals[0] === 'demo'
  let explicit: Target | undefined
  const bare = demo ? undefined : positionals.join(' ').trim()
  // A lone word that isn't a program is most likely a command this version doesn't have
  // (a typo, or a newer skill on an older CLI). Starting it as a server would hang.
  if (bare && positionals.length === 1 && !/^https?:\/\//.test(bare) && !/[\s/\\.]/.test(bare) && !onPath(bare)) {
    console.error(`Unknown command "${bare}" in mcp-dev-studio ${pkg.version}. To test a stdio server, pass its full command, e.g. "node server.js".\n\n${HELP}`)
    process.exit(2)
  }
  const targetUrl = values.url ?? (bare && /^https?:\/\//.test(bare) ? bare : undefined)
  if (targetUrl) {
    const headers: Record<string, string> = {
      // Headers handed to a proxy by the studio arrive via env, never argv (tokens stay out of `ps`).
      ...(process.env.STUDIO_PROXY_HEADERS ? (JSON.parse(process.env.STUDIO_PROXY_HEADERS) as Record<string, string>) : {}),
      ...Object.fromEntries((values.header ?? []).map((h) => [h.slice(0, h.indexOf(':')).trim(), h.slice(h.indexOf(':') + 1).trim()])),
    }
    if (values['token-file']) headers.Authorization = `Bearer ${readFileSync(resolve(values['token-file']), 'utf8').trim()}`
    explicit = { kind: 'http', url: targetUrl, ...(Object.keys(headers).length ? { headers } : {}) }
  } else if (values.stdio || bare) explicit = { kind: 'stdio', command: (values.stdio || bare)!, cwd: values.cwd ? resolve(values.cwd) : project }
  else if (demo) explicit = { kind: 'stdio', command: `"${process.execPath}" "${DEMO_ENTRY}"` }

  const ws = new Workspace(project, { store: values.store ? resolve(values.store) : undefined, skills: values.skills ? resolve(values.skills) : undefined, watch: values.watch?.map((w) => resolve(w)) })

  // ── skill: teach the coding agent in this repo (Claude Code, Codex) to iterate with the studio ──
  if (command === 'skill' || command === 'setup') {
    // Inside the repo: relative. In the private store: ~/… so the path reads the same for everyone.
    const rel = (p: string) => (relative(project, p).startsWith('..') ? p.replace(homedir(), '~') : relative(project, p) || '.')
    const text = loopSkill({ store: rel(ws.store.root), skills: rel(ws.skills.dir), tests: rel(ws.store.testsDir), server: ws.store.savedServer()?.name ?? autoPick(await discover(project))?.name ?? 'the MCP server', version: pkg.version })
    if (values.print) return void process.stdout.write(text)
    for (const dir of SKILL_DIRS) {
      mkdirSync(join(project, dir), { recursive: true })
      writeFileSync(join(project, dir, 'SKILL.md'), text)
      console.log(`  wrote ${dir}/SKILL.md`)
    }
    console.log(`\n  Claude Code and Codex in this folder now know how to test and tune your server with mcp-dev-studio.\n  Try: "test how agents use this server and fix what fails"  ·  keep \`npx @chapterdev/mcp-dev-studio\` open to watch\n`)
    return
  }

  // ── open: make a studio for this folder appear (starting one in the background if needed) ──
  // So an agent mid-loop can show the person the UI and keep working: this returns, the studio stays up.
  if (command === 'open') {
    const first = Number(values.port ?? process.env.PORT ?? 4300)
    const studioFor = (p: number) =>
      fetch(`http://127.0.0.1:${p}/api/state`, { signal: AbortSignal.timeout(800) })
        .then((r) => r.json() as Promise<{ project?: string }>)
        .then((st) => (st.project === project ? p : undefined))
        .catch(() => undefined)
    const find = async () => {
      for (let p = first; p < first + 20; p++) {
        const hit = await studioFor(p)
        if (hit) return hit
      }
      return undefined
    }
    let port = await find()
    if (!port) {
      // Start `serve` detached; it outlives this command. Pass through the same connection flags.
      spawn(process.execPath, [process.argv[1]!, 'serve', ...argv.filter((a) => a !== '--no-open'), '--no-open'], { stdio: 'ignore', detached: true }).on('error', () => {}).unref()
      for (let i = 0; i < 40 && !port; i++) {
        await new Promise((r) => setTimeout(r, 500))
        port = await find()
      }
    }
    if (!port) {
      console.error('\n  Could not start the studio. Run `npx @chapterdev/mcp-dev-studio` yourself to see why.\n')
      process.exit(1)
    }
    const openUrl = `http://localhost:${port}`
    console.log(`\n  Studio open for this folder.\n\n  → ${openUrl}\n`)
    openBrowser(openUrl)
    return
  }

  /** What to connect to without asking, and why (for the startup banner). */
  const choose = async (): Promise<{ choice?: OpenChoice; why: string; found: number }> => {
    if (demo) return { choice: { demo: true, target: explicit! }, why: 'built-in demo', found: 0 }
    if (explicit) return { choice: { target: explicit, save: command === 'serve' }, why: 'from the command line', found: 0 }
    const saved = ws.store.savedServer()
    if (saved) return { choice: saved, why: 'the server you picked last time', found: 0 }
    const list = await discover(project)
    const pick = autoPick(list)
    return pick ? { choice: { name: pick.name, target: pick.target, start: pick.start, save: true }, why: `found in ${pick.from}`, found: list.length } : { why: '', found: list.length }
  }

  // ── proxy: stdout is the MCP channel, so log only to stderr ──
  if (command === 'proxy') {
    const target = explicit ?? ws.store.savedServer()?.target
    if (!target) {
      console.error('studio proxy needs a server: --stdio "<cmd>" or --url <url>')
      process.exit(2)
    }
    const storeRoot = ws.store.root
    // --ingest sends to a running studio (which persists); otherwise write to disk directly.
    const sinks = [values.ingest ? httpSink(values.ingest) : values.samples ? (e: TrafficEvent) => ws.store.appendTraffic([e]) : fileSink(join(storeRoot, 'traffic'))]
    let upstream
    if (target.kind === 'stdio') {
      const [cmd, ...args] = splitCommand(target.command)
      upstream = new StdioClientTransport({ command: cmd!, args, cwd: target.cwd, env: { ...(process.env as Record<string, string>), ...target.env }, stderr: 'inherit' })
    } else upstream = new StreamableHTTPClientTransport(new URL(target.url), { requestInit: { headers: target.headers } })
    const overrides = values.overrides ? (JSON.parse(readFileSync(values.overrides, 'utf8')) as Overrides) : undefined
    await recordingPipe(new StdioServerTransport(), upstream, (e) => sinks.forEach((s) => s(e)), { sessionId: values.session, source: (values.source as TrafficEvent['source']) ?? 'proxy', overrides, samples: values.samples })
    // When the client (Claude Code, Cursor…) goes away, take the server down with us.
    const quit = () => void upstream.close().finally(() => process.exit(0))
    process.stdin.on('end', quit)
    process.stdin.on('close', quit)
    process.on('SIGTERM', quit)
    process.stderr.write(`[mcp-dev-studio proxy] recording to ${values.ingest ?? join(storeRoot, 'traffic')}\n`)
    return
  }

  // Reading the last results needs no server and no agent.
  if (command === 'eval' && values.last) {
    const code = lastResultsCli(ws.store, { filter: values.journey, failed: values.failed, json: values.json })
    await ws.close()
    process.exit(code)
  }

  if (command === 'eval' || command === 'check') {
    const { choice } = await choose()
    if (!choice) {
      console.error('No server to test. Pass --stdio "<cmd>" or --url <url>, or run `npx @chapterdev/mcp-dev-studio` once and pick one.')
      process.exit(2)
    }
    try {
      await ws.open({ ...choice, save: false })
    } catch (e) {
      console.error(`Could not connect to ${ws.conn.state.label}: ${(e as Error).message}\n${ws.conn.state.stderr.slice(-10).join('\n')}`)
      await ws.close()
      process.exit(2)
    }
    if (command === 'check') {
      const report = checkReport({ surface: ws.conn.surface!, overrides: ws.store.overrides(), skills: ws.skills.list(), skillsDir: ws.skills.dir, journeys: ws.store.journeys<Journey>(), testsDir: ws.store.testsDir })
      if (values.json) console.log(JSON.stringify(report, null, 2))
      else printCheck(report, (p) => (relative(project, p).startsWith('..') ? p.replace(homedir(), '~') : relative(project, p) || '.'))
      await ws.close()
      process.exit(0)
    }
    // Agents read this too, so an upgrade's better instructions reach them.
    const stale = outdatedSkills(project, pkg.version)
    if (stale.length) console.error(`Note: the mcp-dev-studio skill in ${stale.join(' and ')} is from an older version. Run \`npx @chapterdev/mcp-dev-studio setup\` to update it.`)
    const code = await runEvalCli({ conn: ws.conn, store: ws.store, skills: ws.skills, filter: values.journey, json: values.json, trials: values.trials ? Number(values.trials) : undefined, failed: values.failed, note: values.note, hosts: values.host ? (values.host.split(',').map((h) => h.trim()).filter(Boolean) as HostId[]) : undefined })
    await ws.close()
    process.exit(code)
  }

  // ── serve ──
  const first = Number(values.port ?? process.env.PORT ?? 4300)
  // Already open on this project? Just show it.
  for (let p = first; p < first + 20; p++) {
    const other = await fetch(`http://127.0.0.1:${p}/api/state`, { signal: AbortSignal.timeout(800) }).then((r) => r.json() as Promise<{ project?: string }>).catch(() => undefined)
    if (other?.project === project && !explicit && !demo) {
      const url = `http://localhost:${p}`
      console.log(`\n  MCP Dev Studio is already open for this folder.\n\n  → ${url}\n`)
      openBrowser(url)
      return
    }
  }
  const started = await listenFrom((port) => createApp({ workspace: ws, uiDir: join(here, 'ui'), version: pkg.version, ingestUrl: `http://127.0.0.1:${port}/api/ingest` }), first)
  if (!started) {
    console.error(`Ports ${first}–${first + 19} are all in use. Pass --port <n>.`)
    process.exit(2)
  }
  const { server, port } = started
  const url = `http://localhost:${port}`
  const shutdown = async () => {
    server.close()
    await ws.close()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)

  const agents = Promise.all([detectClaudeCode(), detectCodex()])
  const { choice, why, found } = await choose()
  const dim = (t: string) => (process.stdout.isTTY ? `\x1b[2m${t}\x1b[22m` : t)
  console.log(`\n  MCP Dev Studio ${pkg.version}  ${dim(project)}\n`)
  if (choice) {
    const label = choice.demo ? 'Ledgerly (demo)' : (choice.name ? `${choice.name}  ` : '') + dim(choice.target.kind === 'http' ? choice.target.url : choice.target.command)
    console.log(`  server   ${label}\n           ${dim(why)}`)
  } else console.log(found ? `  server   ${found} found in this project: pick one in the browser` : '  server   none found yet: add one in the browser, or try the demo')
  const [cc, cx] = await agents
  if (cc.available || cx.available) console.log(`  agents   ${[cc.available && `Claude Code ${cc.version}`, cx.available && `Codex ${cx.version}`].filter(Boolean).join(' · ')}`)
  else console.log(`\n  ! Agents run in Claude Code or Codex, and neither is ready.\n      ${cc.installed ? cc.fix : cx.installed ? cx.fix : cc.fix}`)
  console.log(`\n  → ${url}\n`)
  if (!values['no-open'] && process.stdout.isTTY) openBrowser(url)
  if (choice) {
    ws.open(choice, (l) => process.stdout.write(dim(`  │ ${l}\n`))).then(
      () => console.log(`  ✓ connected: ${ws.conn.surface?.tools.length ?? 0} tools`),
      (e: Error) => console.error(`  ! ${e.message.split('\n')[0]}\n    Fix it, or pick another server in the browser.`),
    )
  }
}

function onPath(cmd: string) {
  const exts = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : ['']
  return (process.env.PATH ?? '').split(delimiter).some((dir) => exts.some((ext) => dir && existsSync(join(dir, cmd + ext))))
}

function openBrowser(url: string) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open'
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
  spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref()
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exit(1)
})
