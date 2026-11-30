// The project the studio is open on, and the server it's connected to.
//
// The server can change while the studio runs (the connect screen), so the
// connection, store and skills live here and the HTTP API reads them on every
// request. It also owns a local HTTP server's dev process when the studio
// started it, and stops it on exit.

import { EventEmitter } from 'node:events'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpConnection } from './mcp/connection.js'
import { Store, type SavedServer } from './store.js'
import { SkillStore } from './skills/skills.js'
import { seedDemo } from './demo/seed.js'
import { probe } from './discover.js'
import type { Target } from './types.js'

const here = dirname(fileURLToPath(import.meta.url))
export const DEMO_ENTRY = join(here, 'demo', 'stdio.js')
const UNSET: Target = { kind: 'stdio', command: '' }

const SHARED_README = `# MCP Dev Studio tests

Tests for this repo's MCP server: prompts, and what a real agent (Claude Code, Codex) should do with them.
Run them with \`npx @chapterdev/mcp-dev-studio\` (Tests tab) or \`npx @chapterdev/mcp-dev-studio eval\`.
Each person's results and history stay on their own machine; only the tests are shared.
`

export interface OpenChoice extends SavedServer {
  demo?: boolean
  /** Remember it in .mcp-dev-studio/server.json for the next `studio` with no flags. */
  save?: boolean
}

export class Workspace extends EventEmitter {
  conn: McpConnection
  store: Store
  skills: SkillStore
  demo = false
  private dev?: ChildProcess

  constructor(
    readonly project: string,
    private opts: { store?: string; skills?: string; watch?: string[] } = {},
  ) {
    super()
    this.store = new Store(this.storeRoot(false))
    this.useSharedTests()
    this.skills = new SkillStore(this.skillsDir(false))
    this.conn = new McpConnection(UNSET, { unset: true })
  }

  /**
   * Hidden by default: the studio's data lives in ~/.mcp-dev-studio/projects/<repo>-<hash>,
   * so nothing shows up in the repo. A repo that already has a full .mcp-dev-studio/
   * (settings, tests…) from an earlier version keeps using it.
   */
  private storeRoot(demo: boolean) {
    if (this.opts.store) return this.opts.store
    const local = join(this.project, '.mcp-dev-studio')
    const legacy = ['settings.json', 'journeys', 'demo'].some((f) => existsSync(join(local, f)))
    const base = legacy ? local : join(homedir(), '.mcp-dev-studio', 'projects', `${basename(this.project).replace(/[^\w.-]+/g, '-')}-${createHash('sha1').update(this.project).digest('hex').slice(0, 8)}`)
    return demo ? join(base, 'demo') : base
  }

  /** Tests shared with the team: <repo>/.mcp-dev-studio/tests, committed with the code. */
  get sharedTestsDir() {
    return join(this.project, '.mcp-dev-studio', 'tests')
  }

  private useSharedTests() {
    if (!this.demo && existsSync(this.sharedTestsDir)) this.store.testsDir = this.sharedTestsDir
  }

  /** Share the tests with the team (move them into the repo), or make them private again. */
  shareTests(on: boolean) {
    if (on) {
      this.store.moveTests(this.sharedTestsDir)
      const readme = join(this.project, '.mcp-dev-studio', 'README.md')
      if (!existsSync(readme)) writeFileSync(readme, SHARED_README)
    } else {
      this.store.moveTests(undefined)
      // Leave the repo as it was: drop the folder if nothing else is in it.
      for (const dir of [this.sharedTestsDir, join(this.project, '.mcp-dev-studio')]) {
        try {
          const left = readdirSync(dir).filter((f) => f !== 'README.md')
          if (!left.length) rmSync(dir, { recursive: true, force: true })
        } catch {
          /* gone already */
        }
      }
    }
    this.emit('tests-moved')
  }

  /**
   * --skills, else where the repo already keeps its skills: skills/, .claude/skills/
   * (Claude Code) or .agents/skills/ (Codex), first one holding a SKILL.md.
   * Otherwise a private folder in the store.
   */
  private skillsDir(demo: boolean) {
    if (this.opts.skills) return this.opts.skills
    if (!demo) {
      for (const rel of ['skills', '.claude/skills', '.agents/skills']) {
        const dir = join(this.project, rel)
        try {
          if (readdirSync(dir).some((d) => d !== 'mcp-dev-studio' && existsSync(join(dir, d, 'SKILL.md')))) return dir
        } catch {
          /* none here */
        }
      }
    }
    return join(this.storeRoot(demo), 'skills')
  }

  get unset() {
    return !!this.conn.state.unset
  }

  /** Point the studio at a server. Resolves once connected; throws with a readable reason if it can't. */
  async open(choice: OpenChoice, onLog?: (line: string) => void) {
    await this.stopServer()
    const demo = !!choice.demo
    const target: Target = demo ? { kind: 'stdio', command: `"${process.execPath}" "${DEMO_ENTRY}"` } : choice.target
    if (demo !== this.demo || this.unset) {
      this.store = new Store(this.storeRoot(demo))
      // Seed before SkillStore creates the folder: seeding skips a folder that exists.
      if (demo) seedDemo(this.store, this.skillsDir(demo))
      this.skills = new SkillStore(this.skillsDir(demo))
    }
    this.demo = demo
    this.useSharedTests()
    const conn = new McpConnection(target, {
      demo,
      name: choice.name,
      watch: this.opts.watch ?? (demo ? [dirname(DEMO_ENTRY)] : undefined),
      onTraffic: (e) => this.store.appendTraffic([e]),
    })
    this.conn = conn
    this.emit('switch')
    if (target.kind === 'http' && choice.start && !(await probe(target.url, target.headers)).running) {
      await this.startServer(target.url, choice.start, (l) => (conn.note(l), onLog?.(l)))
    }
    await conn.connect()
    if (choice.save && !demo) this.store.saveServer({ name: choice.name, target, start: choice.start })
  }

  /** Run a local HTTP server's dev command and wait until its URL answers. */
  private async startServer(url: string, start: { command: string; cwd: string }, log: (line: string) => void) {
    log(`$ ${start.command}`)
    const child = spawn(start.command, { cwd: start.cwd, shell: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, FORCE_COLOR: '0' } })
    this.dev = child
    // Don't leave the dev server behind if the studio dies without cleaning up.
    process.once('exit', () => {
      try {
        if (child.exitCode === null && child.pid) process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGTERM')
      } catch {
        /* gone */
      }
    })
    const tail: string[] = []
    const onData = (d: Buffer) => d.toString().split('\n').filter(Boolean).forEach((l) => (tail.push(l), tail.length > 30 && tail.shift(), log(l)))
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    let exited: number | null | undefined
    child.on('exit', (code) => (exited = code))
    const until = Date.now() + 120_000
    while (Date.now() < until) {
      if (exited !== undefined) throw new Error(`\`${start.command}\` exited (code ${exited}) before ${url} came up:\n${tail.slice(-8).join('\n')}`)
      if ((await probe(url, undefined, 1000)).running) return
      await new Promise((r) => setTimeout(r, 750))
    }
    throw new Error(`${url} didn't come up within 2 minutes of \`${start.command}\``)
  }

  private async stopServer() {
    await this.conn.close().catch(() => {})
    const child = this.dev
    this.dev = undefined
    if (!child || child.exitCode !== null) return
    try {
      if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGTERM')
      else child.kill('SIGTERM')
    } catch {
      /* already gone */
    }
  }

  async close() {
    await this.stopServer()
  }
}
