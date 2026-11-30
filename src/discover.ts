// Find the MCP server(s) a project already has, so `npx @chapterdev/mcp-dev-studio` can
// start without flags.
//
// Sources, most trusted first:
//   - .mcp.json, .cursor/mcp.json, .vscode/mcp.json (servers the project declares)
//   - Claude Code's local-scope servers for this folder (~/.claude.json)
//   - package.json / pyproject.toml of the project and its workspaces: a package
//     that depends on an MCP SDK, with its transport read from the source
//
// Nothing here starts a process or contacts a remote host. Only localhost URLs
// are probed (one initialize POST, to see whether the server is up and wants a token).

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import type { Target } from './types.js'

export interface Candidate {
  id: string
  name: string
  /** Where it was found, for people: ".mcp.json", "Claude Code", "packages/server". */
  from: string
  target: Target
  /** stdio, or HTTP on this machine. Remote servers are never connected to automatically. */
  local: boolean
  /** Declared as an MCP server in a config file (vs. guessed from a package). */
  declared: boolean
  /** For a local HTTP server that isn't up: the command that starts it. */
  start?: { command: string; cwd: string }
  /** Local HTTP only: whether it answered, and whether it asked for a token. */
  running?: boolean
  needsToken?: boolean
}

const SDK_DEPS = ['@modelcontextprotocol/sdk', '@modelcontextprotocol/server', 'fastmcp', 'mcp-framework', 'mcp-use', 'xmcp', '@vercel/mcp-adapter', 'mcp-handler']
const PY_DEPS = /["'\s](mcp|fastmcp)(\[[^\]]*\])?\s*([<>=~!]|["',\]])/

export const isLocalUrl = (u: string) => {
  try {
    return /^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0|.*\.localhost|.*\.test)$/.test(new URL(u).hostname)
  } catch {
    return false
  }
}

const idOf = (t: Target) => createHash('sha1').update(t.kind === 'stdio' ? `${t.cwd ?? ''}|${t.command}` : t.url).digest('hex').slice(0, 10)

/** Expand ${VAR} and ${VAR:-default}, as Claude Code does in .mcp.json. */
function expand(s: string, env = process.env): string {
  return s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, k: string, d?: string) => env[k] ?? d ?? '')
}

const quote = (a: string) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `"${a.replace(/"/g, '\\"')}"`)

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch {
    return undefined
  }
}

type ServerEntry = { type?: string; command?: string; args?: string[]; env?: Record<string, string>; cwd?: string; url?: string; headers?: Record<string, string> }

function fromEntry(name: string, e: ServerEntry, from: string, cwd: string): Candidate | undefined {
  let target: Target
  if (e.url || e.type === 'http' || e.type === 'sse' || e.type === 'streamable-http') {
    if (!e.url) return undefined
    const headers = e.headers ? Object.fromEntries(Object.entries(e.headers).map(([k, v]) => [k, expand(String(v))])) : undefined
    target = { kind: 'http', url: expand(e.url), ...(headers && Object.keys(headers).length ? { headers } : {}) }
  } else if (e.command) {
    const env = e.env ? Object.fromEntries(Object.entries(e.env).map(([k, v]) => [k, expand(String(v))])) : undefined
    target = { kind: 'stdio', command: [e.command, ...(e.args ?? [])].map((a) => quote(expand(String(a)))).join(' '), cwd: e.cwd ? resolve(cwd, expand(e.cwd)) : cwd, ...(env ? { env } : {}) }
  } else return undefined
  return { id: idOf(target), name, from, target, local: target.kind === 'stdio' || isLocalUrl(target.url), declared: true }
}

function configServers(root: string): Candidate[] {
  const out: Candidate[] = []
  for (const [file, key] of [['.mcp.json', 'mcpServers'], ['.cursor/mcp.json', 'mcpServers'], ['.vscode/mcp.json', 'servers']] as const) {
    const json = readJson<Record<string, Record<string, ServerEntry>>>(join(root, file))
    for (const [name, e] of Object.entries(json?.[key] ?? json?.mcpServers ?? {})) {
      const c = fromEntry(name, e, file, root)
      if (c) out.push(c)
    }
  }
  return out
}

/** Claude Code's "local" scope: servers added with `claude mcp add` inside this folder (or a parent). */
function claudeLocalServers(root: string): Candidate[] {
  const cfg = readJson<{ projects?: Record<string, { mcpServers?: Record<string, ServerEntry> }> }>(join(homedir(), '.claude.json'))
  if (!cfg?.projects) return []
  for (let dir = root; ; dir = dirname(dir)) {
    const servers = cfg.projects[dir]?.mcpServers
    if (servers && Object.keys(servers).length) {
      return Object.entries(servers)
        .map(([name, e]) => fromEntry(name, e, 'Claude Code', dir))
        .filter((c): c is Candidate => !!c)
    }
    if (dirname(dir) === dir) return []
  }
}

// ── packages that are MCP servers ──

type Pkg = { name?: string; bin?: string | Record<string, string>; main?: string; scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string>; workspaces?: string[] | { packages?: string[] } }

function packageManager(root: string) {
  for (let dir = root; ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'pnpm-lock.yaml'))) return 'pnpm'
    if (existsSync(join(dir, 'bun.lockb')) || existsSync(join(dir, 'bun.lock'))) return 'bun'
    if (existsSync(join(dir, 'yarn.lock'))) return 'yarn'
    if (existsSync(join(dir, 'package-lock.json'))) return 'npm'
    if (dirname(dir) === dir) return 'npm'
  }
}

/** Workspace package folders: package.json "workspaces" or pnpm-workspace.yaml, `dir/*` globs only. */
function workspaceDirs(root: string, pkg?: Pkg): string[] {
  const globs: string[] = []
  const ws = pkg?.workspaces
  globs.push(...(Array.isArray(ws) ? ws : ws?.packages ?? []))
  try {
    const yaml = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8')
    for (const m of yaml.matchAll(/^\s*-\s*['"]?([^'"\n#]+?)['"]?\s*$/gm)) globs.push(m[1]!)
  } catch {
    /* not pnpm */
  }
  const dirs: string[] = []
  for (const g of globs) {
    if (g.startsWith('!')) continue
    if (g.endsWith('/*') || g.endsWith('/**')) {
      const base = join(root, g.replace(/\/\*\*?$/, ''))
      try {
        for (const d of readdirSync(base)) if (existsSync(join(base, d, 'package.json')) || existsSync(join(base, d, 'pyproject.toml'))) dirs.push(join(base, d))
      } catch {
        /* missing folder */
      }
    } else if (existsSync(join(root, g))) dirs.push(join(root, g))
  }
  return dirs
}

/** Source files worth reading to learn the transport, port and path (bounded). */
function sourceFiles(dir: string, limit = 400): string[] {
  const out: string[] = []
  const walk = (d: string, depth: number) => {
    if (out.length >= limit || depth > 5) return
    let entries: string[]
    try {
      entries = readdirSync(d)
    } catch {
      return
    }
    for (const e of entries) {
      if (/^(node_modules|dist|build|\.next|\.git|\.repos|coverage|out|\.venv|venv|__pycache__|\.mcp-dev-studio)$/.test(e) || e.startsWith('.')) continue
      const p = join(d, e)
      let st
      try {
        st = statSync(p)
      } catch {
        continue
      }
      if (st.isDirectory()) walk(p, depth + 1)
      else if (/\.(m?[jt]sx?|cjs|py)$/.test(e) && !/\.(test|spec|d)\./.test(e) && st.size < 400_000) out.push(p)
      if (out.length >= limit) return
    }
  }
  walk(dir, 0)
  return out
}

interface Scan {
  stdio: boolean
  http: boolean
  port?: number
  path?: string
}

const JS_STDIO = /\bStdioServerTransport\b|transportType\s*:\s*["']stdio["']/
const JS_HTTP = /\b(StreamableHTTPServerTransport|SSEServerTransport|createMcpHandler)\b|transportType\s*:\s*["'](httpStream|sse)["']/
const PY_STDIO = /\bstdio_server\b|\.run\(\s*\)|\.run\(\s*transport\s*=\s*["']stdio["']/
const PY_HTTP = /\.run\(\s*transport\s*=\s*["'](streamable-http|http|sse)["']|streamable_http_app|sse_app/

/** PORT=… from the package's or project's .env files (dev scripts usually load them). */
function envPort(dirs: string[]): number | undefined {
  for (const d of dirs) {
    for (const f of ['.env', '.env.local', '.env.development', '.env.example']) {
      try {
        const m = /^\s*PORT\s*=\s*["']?(\d{2,5})/m.exec(readFileSync(join(d, f), 'utf8'))
        if (m) return Number(m[1])
      } catch {
        /* no file */
      }
    }
  }
  return undefined
}

function scanSource(dir: string, root: string): Scan {
  const scan: Scan = { stdio: false, http: false }
  const ports: { port: number; score: number }[] = []
  for (const f of sourceFiles(dir)) {
    const src = readFileSync(f, 'utf8')
    const py = f.endsWith('.py')
    const stdio = (py ? PY_STDIO : JS_STDIO).test(src)
    const http = (py ? PY_HTTP : JS_HTTP).test(src)
    scan.stdio ||= stdio
    scan.http ||= http
    // A default port: `PORT ?? 3001`, `PORT ? Number(PORT) : 3001`, `.listen(3001`, `port: 3001`, `port=3001`.
    for (const m of src.matchAll(/(?:PORT\b[^\n;]{0,40}?(?:\?\?|\|\||:|\bor\b)\s*|\.listen\(\s*|\bport\s*[:=]\s*)["']?(\d{4,5})(?![\d_])/g)) {
      const port = Number(m[1])
      if (port < 1024 || port > 65535) continue
      const score = (/PORT/.test(m[0]) ? 3 : 0) + (/\.listen/.test(m[0]) ? 2 : 0) + (http ? 2 : 0) + (/(^|\/)(index|server|main|app)\.\w+$/.test(f) ? 1 : 0)
      ports.push({ port, score })
    }
    if (!scan.path && http) scan.path = /["'`](\/(?:api\/)?mcp)["'`]/.exec(src)?.[1]
  }
  if (!scan.path) for (const f of sourceFiles(dir, 80)) if ((scan.path = /["'`](\/(?:api\/)?mcp)["'`]/.exec(readFileSync(f, 'utf8'))?.[1])) break
  scan.port = envPort([dir, root]) ?? ports.sort((a, b) => b.score - a.score)[0]?.port
  return scan
}

function scriptFor(pkg: Pkg, prefer: string[]) {
  return prefer.find((s) => pkg.scripts?.[s])
}

function nodePackage(dir: string, root: string): Candidate[] {
  const pkg = readJson<Pkg>(join(dir, 'package.json'))
  if (!pkg) return []
  const deps = { ...pkg.dependencies, ...pkg.devDependencies }
  if (!SDK_DEPS.some((d) => d in deps)) return []
  const scan = scanSource(dir, root)
  if (!scan.stdio && !scan.http) return []
  const pm = packageManager(dir)
  const run = (script: string) => (pm === 'npm' ? `npm run -s ${script}` : pm === 'yarn' ? `yarn -s ${script}` : `${pm} run -s ${script}`)
  const name = pkg.name || basename(dir)
  const from = relative(root, dir) || 'package.json'
  const out: Candidate[] = []
  if (scan.stdio) {
    const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin ? Object.values(pkg.bin)[0] : undefined
    const script = scriptFor(pkg, ['mcp', 'stdio', 'start:stdio', 'start', 'dev'])
    const command = bin && existsSync(join(dir, bin)) ? `node ${quote(bin)}` : script ? run(script) : undefined
    if (command) {
      const target: Target = { kind: 'stdio', command, cwd: dir }
      out.push({ id: idOf(target), name, from, target, local: true, declared: false })
    }
  }
  if (scan.http) {
    const url = `http://localhost:${scan.port ?? 3000}${scan.path ?? '/mcp'}`
    const target: Target = { kind: 'http', url }
    const script = scriptFor(pkg, ['dev', 'start', 'serve'])
    out.push({ id: idOf(target), name, from, target, local: true, declared: false, ...(script ? { start: { command: run(script), cwd: dir } } : {}) })
  }
  return out
}

function pythonPackage(dir: string, root: string): Candidate[] {
  let toml: string
  try {
    toml = readFileSync(join(dir, 'pyproject.toml'), 'utf8')
  } catch {
    return []
  }
  if (!PY_DEPS.test(toml)) return []
  const scan = scanSource(dir, root)
  if (!scan.stdio && !scan.http) return []
  const uv = existsSync(join(dir, 'uv.lock')) || existsSync(join(root, 'uv.lock'))
  const script = /\[project\.scripts\]\s*\n\s*([\w-]+)\s*=/.exec(toml)?.[1]
  const name = /^name\s*=\s*["']([^"']+)/m.exec(toml)?.[1] ?? basename(dir)
  if (!script || !scan.stdio) return []
  const target: Target = { kind: 'stdio', command: uv ? `uv run ${script}` : script, cwd: dir }
  return [{ id: idOf(target), name, from: relative(root, dir) || 'pyproject.toml', target, local: true, declared: false }]
}

function packageServers(root: string): Candidate[] {
  const pkg = readJson<Pkg>(join(root, 'package.json'))
  const dirs = [root, ...workspaceDirs(root, pkg)]
  return dirs.flatMap((d) => [...nodePackage(d, root), ...pythonPackage(d, root)])
}

// ── probing ──

/** POST an initialize to a local URL: is anything there, and does it want a token? */
export async function probe(url: string, headers?: Record<string, string>, timeoutMs = 1500): Promise<{ running: boolean; needsToken: boolean }> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mcp-dev-studio-probe', version: '0' } } }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    void res.body?.cancel().catch(() => {})
    return { running: true, needsToken: res.status === 401 || res.status === 403 }
  } catch {
    return { running: false, needsToken: false }
  }
}

/** Everything that looks like an MCP server for this folder, best first. */
export async function discover(root: string): Promise<Candidate[]> {
  const seen = new Map<string, Candidate>()
  for (const c of [...configServers(root), ...claudeLocalServers(root), ...packageServers(root)]) {
    // The same server can be declared and detected; keep the declared one, but learn how to start it.
    const prev = seen.get(c.id)
    if (prev) prev.start ??= c.start
    else seen.set(c.id, c)
  }
  const list = [...seen.values()]
  await Promise.all(
    list.filter((c) => c.target.kind === 'http' && c.local).map(async (c) => Object.assign(c, await probe((c.target as { url: string }).url, (c.target as { headers?: Record<string, string> }).headers))),
  )
  const score = (c: Candidate) => (c.local ? 0 : 100) + (c.declared ? 0 : 10) + (c.target.kind === 'http' && !c.running ? 5 : 0)
  return list.sort((a, b) => score(a) - score(b))
}

/**
 * The one candidate safe to connect to without asking, if there is exactly one:
 * a declared stdio server, or a local HTTP server that's up and needs no token.
 * Guessed commands are never run without a click.
 */
export function autoPick(list: Candidate[]): Candidate | undefined {
  const ok = list.filter((c) => c.local && (c.target.kind === 'stdio' ? c.declared : c.running && !c.needsToken))
  return ok.length === 1 ? ok[0] : undefined
}
