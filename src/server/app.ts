// The studio's local HTTP API (+ the built UI). Bound to 127.0.0.1 only.

import express, { type Request, type Response } from 'express'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { Workspace } from '../workspace.js'
import { autoPick, discover, type Candidate } from '../discover.js'
import { watchStore } from '../store-watch.js'
import { modelOptions } from '../hosts/models.js'
import { changesBetween, movement, type Attempt } from '../eval/attempts.js'
import type { Overrides, Settings, TrafficEvent } from '../types.js'
import { buildProductMap } from '../analysis/surface.js'
import { lintSurface, lintTraffic } from '../analysis/lint.js'
import { estimateToolCost, exactToolTokens } from '../analysis/tokens.js'
import { SkillStore, draftSkill, lintSkill, polishSkill } from '../skills/skills.js'
import { addSummaries, type HostSession, type RunEvent, type RunSummary, type SkillRef } from '../agent/runner.js'
import { providerFor, type Provider } from '../agent/providers.js'
import { average, loadSkills as loadSkillIds, ratesOf, runJourney, runTrial, slugify, type Journey, type JourneyResult } from '../eval/journeys.js'
import { aggregate } from '../analytics/aggregate.js'
import { anyAgentAvailable, askAgent, createSession, detectHosts, type HostDeps, type SessionSpec } from '../hosts/index.js'
import { coerceArgs, planPrefill } from '../analysis/prefill.js'
import { fillWithModel } from '../agent/fill.js'
import { DEMO_STARTERS, startersKey, templateStarters, writeStarters } from '../agent/starters.js'
import type { JudgeVerdict } from '../agent/judge.js'

export interface AppDeps {
  workspace: Workspace
  uiDir: string
  version: string
  /** Where host proxies stream traffic (this server's /api/ingest). */
  ingestUrl?: string
  /** Test seam: build sessions some other way (e.g. a scripted model). */
  sessionFactory?: (spec: SessionSpec, deps: HostDeps) => HostSession
}

export function createApp({ workspace: ws, uiDir, version, ingestUrl, sessionFactory }: AppDeps) {
  const app = express()
  // The API can start processes (connect, reset commands), so only this machine's
  // own pages may use it. A Host check stops DNS rebinding (evil.example → 127.0.0.1);
  // an Origin check stops other sites' pages from posting. CLIs and proxies send no Origin.
  app.use((req, res, next) => {
    if (!isLocalHost(req.headers.host)) return void res.status(403).json({ error: 'MCP Dev Studio only answers on localhost' })
    const origin = req.headers.origin
    if (origin && !isLocalOrigin(origin)) return void res.status(403).json({ error: 'Cross-origin requests are not allowed' })
    next()
  })
  app.use(express.json({ limit: '20mb' }))
  /** Live Playground conversations. `chat` groups the agents answering side by side, so history reopens them together. */
  const sessions = new Map<string, { session: HostSession; lastUsed: number; chat?: string; lane?: { host?: string; model?: string } }>()
  // The server can change under us (connect screen); these follow the workspace.
  let { conn, store, skills } = ws
  const hostDeps = (): HostDeps => ({ conn, store, ingestUrl })
  const newSession = (spec: SessionSpec, source: 'sandbox' | 'eval' = 'sandbox') => (sessionFactory ?? createSession)(spec, { ...hostDeps(), source })
  // Close conversations nobody has touched for 30 minutes (each one holds a Claude Code process and a server).
  setInterval(() => {
    for (const [id, x] of sessions) if (Date.now() - x.lastUsed > 30 * 60_000) void x.session.close(), sessions.delete(id)
  }, 60_000).unref()
  const clients = new Set<Response>()
  let exact: Awaited<ReturnType<typeof exactToolTokens>> & { hash: string; model: string } | undefined

  const broadcast = (event: string, data: unknown) => {
    for (const res of clients) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }
  /** The UI never needs auth headers; keep tokens out of the browser. */
  const publicState = (s = conn.state) => (s.target.kind === 'http' && s.target.headers ? { ...s, target: { ...s.target, headers: Object.fromEntries(Object.keys(s.target.headers).map((k) => [k, '•••'])) } } : s)
  const attach = () => {
    conn.on('state', (s) => broadcast('state', publicState(s)))
    conn.on('surface', (surface, diff) => broadcast('surface', { hash: surface.hash, diff }))
    conn.on('hot-reload', (file) => broadcast('hot-reload', { file }))
  }
  attach()
  // Files changed by anyone (the UI, Claude in a terminal, CI results) reach the page as they land.
  let unwatch = () => {}
  const rewatch = () => {
    unwatch()
    unwatch = watchStore(store.root, skills.dir, (areas) => broadcast('store', { areas }), store.testsDir)
  }
  rewatch()
  ws.on('tests-moved', () => (rewatch(), broadcast('store', { areas: ['tests'] })))
  ws.on('switch', () => {
    ;({ conn, store, skills } = ws)
    rewatch()
    exact = undefined
    for (const [id, x] of sessions) void x.session.close(), sessions.delete(id)
    attach()
    broadcast('state', publicState())
  })

  const keyFor = (p: Settings['provider']) => store.apiKey(p)
  /** A text-only model for one-shot jobs: the API if there's a key, else Claude Code on the developer's plan. */
  const writer = (): Provider => {
    const s = store.settings()
    const key = keyFor(s.provider)
    if (key) return providerFor(s.provider, key)
    const no = () => Promise.reject(new Error('not supported'))
    return { id: 'anthropic', chat: no, json: no, text: async ({ system, prompt }) => (await askAgent(prompt, { system })).result }
  }
  const requireSurface = () => {
    if (!conn.surface) throw httpError(503, 'Not connected to an MCP server')
    return conn.surface
  }
  const loadSkills = (ids: string[] = [], inline: SkillRef[] = []): SkillRef[] => [...loadSkillIds(ids, skills), ...inline]

  // ── state ──
  app.get('/api/state', (_req, res) => {
    res.json({
      version,
      connection: publicState(),
      surface: conn.surface,
      settings: store.settings(),
      keys: { anthropic: !!keyFor('anthropic'), openai: !!keyFor('openai'), anthropicFromEnv: !!process.env.ANTHROPIC_API_KEY, openaiFromEnv: !!process.env.OPENAI_API_KEY },
      storeDir: store.root,
      skillsDir: skills.dir,
      project: ws.project,
      tests: { shared: store.testsShared, dir: store.testsDir, canShare: !ws.demo },
    })
  })

  // ── choosing a server ──
  // Candidates keep their headers server-side; the UI only sees ids.
  let found: Candidate[] = []
  const publicCandidate = (c: Candidate) => ({ ...c, target: c.target.kind === 'http' ? { kind: 'http' as const, url: c.target.url, hasHeaders: !!c.target.headers } : { kind: 'stdio' as const, command: c.target.command, cwd: c.target.cwd } })
  app.get('/api/discover', wrap(async (_req, res) => {
    const [list, hosts] = await Promise.all([discover(ws.project), detectHosts(store)])
    found = list
    res.json({ project: ws.project, candidates: list.map(publicCandidate), suggested: autoPick(list)?.id, agents: hosts.filter((h) => h.id !== 'api'), saved: !!store.savedServer() })
  }))
  app.post('/api/connect', wrap(async (req, res) => {
    const body = req.body as { id?: string; demo?: boolean; command?: string; cwd?: string; url?: string; token?: string; start?: string }
    const bearer = body.token?.trim() ? { Authorization: /^bearer /i.test(body.token.trim()) ? body.token.trim() : `Bearer ${body.token.trim()}` } : undefined
    let choice: Parameters<Workspace['open']>[0]
    if (body.demo) choice = { demo: true, target: { kind: 'stdio', command: '' } }
    else if (body.id) {
      const c = found.find((x) => x.id === body.id)
      if (!c) throw httpError(404, 'That server is no longer listed; refresh')
      const target = c.target.kind === 'http' && bearer ? { ...c.target, headers: { ...c.target.headers, ...bearer } } : c.target
      choice = { name: c.name, target, start: c.start, save: true }
    } else if (body.url?.trim()) {
      choice = { target: { kind: 'http', url: body.url.trim(), ...(bearer ? { headers: bearer } : {}) }, start: body.start?.trim() ? { command: body.start.trim(), cwd: ws.project } : undefined, save: true }
    } else if (body.command?.trim()) {
      choice = { target: { kind: 'stdio', command: body.command.trim(), cwd: body.cwd || ws.project }, save: true }
    } else throw httpError(400, 'Pick a server, or enter a command or URL')
    try {
      await ws.open(choice)
    } catch (e) {
      const c = ws.conn.state
      throw httpError(400, (e as Error).message + (c.stderr.length ? `\n\n${c.stderr.slice(-12).join('\n')}` : ''))
    }
    res.json({ connection: publicState(), surface: conn.surface })
  }))

  app.get('/api/events', (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
    res.write(`event: state\ndata: ${JSON.stringify(publicState())}\n\n`)
    clients.add(res)
    const ping = setInterval(() => res.write(': ping\n\n'), 15000)
    req.on('close', () => {
      clearInterval(ping)
      clients.delete(res)
    })
  })

  app.post('/api/reconnect', wrap(async (_req, res) => {
    if (!conn.state.unset) await conn.reconnect().catch(() => {})
    res.json({ connection: publicState(), surface: conn.surface })
  }))
  app.post('/api/refresh', wrap(async (_req, res) => {
    await conn.refresh()
    res.json({ connection: publicState(), surface: conn.surface })
  }))

  // ── surface analysis ──
  app.get('/api/analysis', (_req, res) => {
    const surface = conn.surface
    if (!surface) return void res.json({ connected: false })
    const overrides = store.overrides()
    const visible = { ...surface, tools: surface.tools.filter((t) => !overrides[t.name]?.hidden) }
    const map = buildProductMap(visible)
    const traffic = store.traffic(30)
    const lint = [...lintSurface(surface, overrides), ...lintTraffic(traffic.filter((e) => visible.tools.some((t) => t.name === e.tool)))]
    const useExact = exact && exact.hash === surface.hash + JSON.stringify(overrides)
    const costs = visible.tools.map((t) => {
      const est = estimateToolCost(t, overrides)
      return useExact && exact!.perTool[t.name] !== undefined ? { ...est, total: exact!.perTool[t.name]!, exact: true } : est
    })
    const instructions = surface.server.instructions ? Math.ceil(surface.server.instructions.length / 3.6) : 0
    res.json({
      connected: true,
      map,
      lint,
      costs,
      budget: {
        tools: costs.reduce((s, c) => s + c.total, 0),
        preamble: useExact ? exact!.preamble : 0,
        instructions,
        total: useExact ? exact!.total + instructions : costs.reduce((s, c) => s + c.total, 0) + instructions,
        exact: !!useExact,
        model: useExact ? exact!.model : undefined,
      },
    })
  })

  app.post('/api/tokens/exact', wrap(async (_req, res) => {
    const surface = requireSurface()
    const key = keyFor('anthropic')
    if (!key) throw httpError(400, 'Exact counts need an Anthropic API key (count_tokens is free).')
    const overrides = store.overrides()
    const model = store.settings().provider === 'anthropic' ? store.settings().model : 'claude-opus-5-5'
    const tools = surface.tools.filter((t) => !overrides[t.name]?.hidden)
    const r = await exactToolTokens(key, model, tools, overrides)
    exact = { ...r, hash: surface.hash + JSON.stringify(overrides), model }
    res.json(exact)
  }))

  app.post('/api/tools/call', wrap(async (req, res) => {
    requireSurface()
    const { name, args } = req.body as { name: string; args?: Record<string, unknown> }
    const out = await conn.callTool(name, args ?? {}, { source: 'sandbox', sessionId: 'manual' })
    res.json({ text: out.text, isError: out.isError, durationMs: out.durationMs, resultTokens: out.resultTokens, ui: out.ui, result: out.result })
  }))

  // ── pre-fill: real values for references, made-up ones for everything else ──
  const prefillCtx = () => ({ tools: requireSurface().tools, samples: store.samples(), traffic: store.traffic(30) })
  app.get('/api/tools/:name/prefill', wrap(async (req, res) => {
    const plan = planPrefill(String(req.params.name), prefillCtx())
    if (!plan) throw httpError(404, 'No such tool')
    res.json(plan)
  }))
  // Run the tool that lists a field's values (read-only tools only), then plan again.
  app.post('/api/tools/:name/lookup', wrap(async (req, res) => {
    const name = String(req.params.name)
    const { field } = req.body as { field: string }
    const plan = planPrefill(name, prefillCtx())
    const lookup = plan?.fields[field]?.lookup
    if (!lookup) throw httpError(400, `Nothing lists values for ${field}`)
    if (!lookup.ready) throw httpError(400, `${lookup.tool} needs ${lookup.missing.join(', ')} first`)
    const sub = planPrefill(lookup.tool, prefillCtx(), 0)!
    const lister = requireSurface().tools.find((t) => t.name === lookup.tool)!
    const args = coerceArgs(lister, Object.fromEntries(Object.entries(sub.fields).filter(([k]) => (lister.inputSchema?.required ?? []).includes(k)).map(([k, f]) => [k, f.value])))
    const out = await conn.callTool(lookup.tool, args, { source: 'sandbox', sessionId: 'manual' })
    res.json({ plan: planPrefill(name, prefillCtx()), ran: { tool: lookup.tool, args, isError: out.isError, text: out.text.slice(0, 400) } })
  }))
  app.post('/api/tools/:name/fill-ai', wrap(async (req, res) => {
    const name = String(req.params.name)
    const tool = requireSurface().tools.find((t) => t.name === name)
    const plan = planPrefill(name, prefillCtx())
    if (!tool || !plan) throw httpError(404, 'No such tool')
    const { intent } = (req.body ?? {}) as { intent?: string }
    res.json(await fillWithModel(tool, plan, store.samples(), intent, { key: keyFor('anthropic') }))
  }))

  // ── first prompts for the Playground ──
  const writing = new Set<string>()
  app.get('/api/starters', wrap(async (_req, res) => {
    const surface = requireSurface()
    if (conn.state.demo) return void res.json({ prompts: DEMO_STARTERS, source: 'demo' })
    const key = startersKey(surface)
    const cached = store.starters()
    if (cached?.key === key && cached.prompts.length) return void res.json({ prompts: cached.prompts, source: 'ai' })
    const fallback = templateStarters(buildProductMap(surface))
    // One small Haiku call per set of tools, in the background; the page asks again.
    const apiKey = keyFor('anthropic')
    const canWrite = !!apiKey || (await anyAgentAvailable())
    if (canWrite && !writing.has(key)) {
      writing.add(key)
      const target = store
      void writeStarters(surface, store.samples(), apiKey)
        .then((prompts) => prompts.length && target.saveStarters({ key, prompts }))
        .catch((e: Error) => conn.note(`couldn't write starter prompts: ${e.message}`))
        .finally(() => writing.delete(key))
    }
    res.json({ prompts: fallback, source: 'template', pending: writing.has(key) })
  }))

  app.get('/api/resource', wrap(async (req, res) => {
    res.json(await conn.readResource(String(req.query.uri)))
  }))

  // ── settings ──
  app.get('/api/settings', (_req, res) => void res.json(store.settings()))
  app.put('/api/settings', (req, res) => void res.json(store.saveSettings(req.body as Partial<Settings>)))
  app.put('/api/secrets', (req, res) => {
    const { anthropicApiKey, openaiApiKey } = req.body as { anthropicApiKey?: string; openaiApiKey?: string }
    store.saveSecrets({ anthropicApiKey, openaiApiKey })
    res.json({ anthropic: !!keyFor('anthropic'), openai: !!keyFor('openai') })
  })
  app.get('/api/overrides', (_req, res) => void res.json(store.overrides()))
  app.put('/api/overrides', (req, res) => {
    store.saveOverrides(req.body as Overrides)
    res.json(store.overrides())
  })

  // ── skills ──
  app.get('/api/skills', (_req, res) => {
    const list = skills.list().map((s) => ({ ...s, lint: lintSkill(s.content, conn.surface, store.overrides()) }))
    res.json({ dir: skills.dir, skills: list })
  })
  app.get('/api/skill', wrap(async (req, res) => void res.json(skills.load(String(req.query.id)))))
  app.put('/api/skill', wrap(async (req, res) => {
    const s = skills.save(String(req.query.id), String((req.body as { content: string }).content))
    res.json({ ...s, lint: lintSkill(s.content, conn.surface, store.overrides()) })
  }))
  app.post('/api/skills', wrap(async (req, res) => {
    const { name, content } = req.body as { name: string; content?: string }
    const body = content ?? `---\nname: ${slugify(name)}\ndescription: \n---\n\n# ${name}\n\n`
    res.json(skills.create(name, body))
  }))
  app.post('/api/skills/lint', (req, res) => void res.json(lintSkill(String((req.body as { content: string }).content ?? ''), conn.surface, store.overrides())))
  app.post('/api/skills/generate', wrap(async (req, res) => {
    const surface = requireSurface()
    const overrides = store.overrides()
    const map = buildProductMap(surface)
    const draft = draftSkill(surface, map, [...lintSurface(surface, overrides), ...lintTraffic(store.traffic(30))])
    const { polish } = req.body as { polish?: boolean }
    if (!polish) return void res.json({ content: draft, polished: false })
    const content = await polishSkill(writer(), store.settings().model, draft, surface)
    res.json({ content, polished: true, draft })
  }))

  // Draft trigger tests for a skill: prompts that should load it, and near-misses that shouldn't.
  app.post('/api/skills/suggest-tests', wrap(async (req, res) => {
    const { content } = req.body as { content: string }
    const tools = (conn.surface?.tools ?? []).map((t) => t.name).join(', ')
    const text = await writer().text({
      model: store.settings().model,
      system: 'You write trigger tests for agent skills. Output only JSON.',
      prompt: `This SKILL.md is installed in Claude Code next to an MCP server with these tools: ${tools}.\n\n${content}\n\nWrite 3 short, realistic user requests that SHOULD make Claude load this skill (phrased the way a real user would, not mentioning the skill), and 2 near-miss requests on the same server that should NOT load it. Reply as JSON: {"should": [..], "shouldNot": [..]}`,
    })
    const m = /\{[\s\S]*\}/.exec(text)
    const parsed = m ? (JSON.parse(m[0]) as { should?: string[]; shouldNot?: string[] }) : {}
    res.json({ should: (parsed.should ?? []).slice(0, 5), shouldNot: (parsed.shouldNot ?? []).slice(0, 5) })
  }))

  // ── hosts ──
  app.get('/api/hosts', wrap(async (_req, res) => void res.json(await detectHosts(store))))
  app.get('/api/models', (_req, res) => void res.json(modelOptions(store.settings())))

  // ── playground conversations ──
  /** One way to run a conversation. `model` ('' = the agent's default) lets the Playground run the same chat on several models side by side. */
  type Variant = { skills?: string[]; skillsInline?: SkillRef[]; overrides?: Overrides; host?: SessionSpec['host']; model?: string }
  const specFrom = (v: Variant, label?: string): SessionSpec => ({
    host: v.host,
    skills: loadSkills(v.skills, v.skillsInline),
    overrides: v.overrides ?? store.overrides(),
    label,
    ...(v.model !== undefined ? { settings: v.host === 'codex' ? { codexModel: v.model } : v.host === 'api' ? (v.model ? { model: v.model } : {}) : { hostModel: v.model } } : {}),
  })

  app.post('/api/sessions', wrap(async (req, res) => {
    requireSurface()
    const body = (req.body ?? {}) as Variant & { chat?: string }
    const session = newSession(specFrom(body, 'playground'))
    sessions.set(session.id, { session, lastUsed: Date.now(), chat: body.chat, lane: { host: body.host, model: body.model } })
    res.json({ id: session.id, host: session.hostId })
  }))

  app.post('/api/sessions/:id/send', wrap(async (req, res) => {
    const x = sessions.get(String(req.params.id))
    if (!x) throw httpError(404, 'This conversation has ended; start a new one')
    x.lastUsed = Date.now()
    const stream = ndjson(res)
    let closed = false
    res.on('close', () => (closed = true))
    await x.session.send(String((req.body as { prompt: string }).prompt), (e) => !closed && stream(e))
    store.saveRun(x.session.id, { ...(x.session.toJSON() as object), chat: x.chat ?? x.session.id, lane: x.lane })
    res.end()
  }))

  // Past Playground conversations, newest first; agents that answered side by side come back together.
  app.get('/api/chats', (_req, res) => {
    type Saved = { id: string; createdAt: string; prompts: string[]; config?: { label?: string }; chat?: string; lane?: { host?: string; model?: string }; host?: string }
    const chats = new Map<string, { chat: string; at: string; prompt: string; turns: number; lanes: { runId: string; host: string; model: string }[] }>()
    for (const r of store.listRuns<Saved>(300)) {
      if (r.config?.label !== 'playground' || !r.prompts?.length) continue
      const key = r.chat ?? r.id
      const c = chats.get(key) ?? { chat: key, at: r.createdAt, prompt: r.prompts[0]!, turns: 0, lanes: [] }
      c.turns = Math.max(c.turns, r.prompts.length)
      if (r.createdAt > c.at) c.at = r.createdAt
      c.lanes.push({ runId: r.id, host: r.lane?.host ?? r.host ?? 'claude-code', model: r.lane?.model ?? '' })
      chats.set(key, c)
    }
    res.json([...chats.values()].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 60))
  })

  app.post('/api/sessions/:id/close', wrap(async (req, res) => {
    const x = sessions.get(String(req.params.id))
    sessions.delete(String(req.params.id))
    await x?.session.close()
    res.json({ ok: true })
  }))

  // ── compare: same prompts, before vs after, N real runs each ──
  app.post('/api/compare', wrap(async (req, res) => {
    requireSurface()
    const { prompts, a, b, judge, trials } = req.body as { prompts: string[]; a: Variant; b: Variant; judge?: string; trials?: number }
    const n = Math.max(1, Math.min(10, trials ?? 1))
    const stream = ndjson(res)
    const side = async (variant: 'a' | 'b', v: Variant) => {
      const results: { pass: boolean; summary: RunSummary; verdict?: JudgeVerdict; error?: string; sessionId: string }[] = []
      for (let t = 0; t < n; t++) {
        stream({ type: 'trial_start', variant, trial: t })
        try {
          const r = await runTrial({ ...specFrom(v, `compare-${variant}`), prompts, judge }, hostDeps(), (event) => stream({ variant, trial: t, event }))
          const pass = judge ? !!r.verdict?.pass : !r.error && !!r.session.summary.host?.usedServer
          store.saveRun(r.session.id, { ...(r.session.toJSON() as object), compare: variant, trial: t, verdict: r.verdict })
          const out = { pass, summary: r.session.summary, verdict: r.verdict, error: r.error, sessionId: r.session.id }
          results.push(out)
          stream({ type: 'trial_end', variant, trial: t, result: out })
        } catch (e) {
          const out = { pass: false, summary: addSummaries([]), error: (e as Error).message, sessionId: '' }
          results.push(out)
          stream({ type: 'trial_end', variant, trial: t, result: out })
        }
      }
      const skillNames = [...new Set(results.flatMap((r) => r.summary.host?.skillsInstalled ?? []))]
      return { rates: ratesOf(results, undefined), skillLoaded: results.filter((r) => (r.summary.host?.skillsLoaded.length ?? 0) > 0).length, skillsInstalled: skillNames, avg: average(results.map((r) => r.summary)), costUsd: results.reduce((x, r) => x + (r.summary.host?.costUsd ?? 0), 0), trials: results }
    }
    const [ra, rb] = await Promise.all([side('a', a), side('b', b)])
    stream({ type: 'compare_end', a: ra, b: rb })
    res.end()
  }))

  // ── tests ──
  // A test that names a skill the project doesn't have can't fail for the right reason; say so.
  const withLast = (j: Journey) => {
    const names = new Set(skills.list().flatMap((s) => [s.name, s.id.replace(/\/SKILL\.md$/, '')]))
    const named = [...(j.assertions.expectSkills ?? []), ...(j.assertions.forbidSkills ?? []), ...(j.skill ? [j.skill] : [])]
    const missingSkills = [...new Set(named.filter((n) => !names.has(n)))]
    return { ...j, last: store.lastJourneyResult<JourneyResult>(j.slug), ...(missingSkills.length ? { missingSkills } : {}) }
  }
  app.get('/api/journeys', (_req, res) => void res.json(store.journeys<Journey>().map(withLast)))
  app.post('/api/journeys', wrap(async (req, res) => {
    const { last: _last, ...j } = req.body as Journey & { last?: unknown }
    const slug = j.slug || slugify(j.name)
    const now = new Date().toISOString()
    const existing = store.journeys<Journey>().find((x) => x.slug === slug)
    const saved: Journey = { ...j, slug, createdAt: existing?.createdAt ?? now, updatedAt: now }
    store.saveJourney(slug, saved)
    res.json(withLast(saved))
  }))
  app.delete('/api/journeys/:slug', wrap(async (req, res) => {
    store.deleteJourney(String(req.params.slug))
    res.json({ ok: true })
  }))
  app.post('/api/journeys/:slug/run', wrap(async (req, res) => {
    requireSurface()
    const j = store.journeys<Journey>().find((x) => x.slug === req.params.slug)
    if (!j) throw httpError(404, 'No such test')
    const { trials, skillOverride } = (req.body ?? {}) as { trials?: number; skillOverride?: { id: string; content: string } }
    const stream = ndjson(res)
    const result = await runJourney(j, {
      ...hostDeps(),
      skills,
      trials,
      skillOverride,
      onEvent: (trial: number, event: RunEvent) => stream({ trial, event }),
      onTrial: (t) => stream({ type: 'trial_end', trial: t.index, result: { ...t, events: undefined } }),
    })
    const lite = { ...result, trials: result.trials.map((t) => ({ ...t, events: undefined })) }
    store.saveJourneyResult(j.slug, { ...lite, at: new Date().toISOString(), draft: !!skillOverride })
    stream({ type: 'journey_result', result: lite })
    res.end()
  }))
  // Tests are private by default; sharing moves them into the repo so teammates get them.
  // What sharing would do, for the confirm dialog: which files, and what git will make of them.
  app.get('/api/tests/share', (_req, res) => {
    const git = (...args: string[]) => {
      try {
        return { ok: true, out: execFileSync('git', args, { cwd: ws.project, stdio: ['ignore', 'pipe', 'ignore'] }).toString() }
      } catch {
        return { ok: false, out: '' }
      }
    }
    const dir = ws.sharedTestsDir
    const inRepo = git('rev-parse', '--is-inside-work-tree').ok
    let files: string[] = []
    try {
      files = readdirSync(store.testsDir).filter((f) => f.endsWith('.json')).sort()
    } catch {
      /* no tests yet */
    }
    res.json({
      shared: store.testsShared,
      dir: relative(ws.project, dir),
      files,
      inRepo,
      // check-ignore exits 0 when the path is ignored.
      ignored: inRepo && git('check-ignore', '-q', join(dir, 'x.json')).ok,
      uncommitted: inRepo && store.testsShared && git('status', '--porcelain', '--', dir).out.trim().length > 0,
    })
  })
  app.post('/api/tests/share', (req, res) => {
    if (ws.demo) return void res.status(400).json({ error: 'The demo has no repo to share tests in' })
    ws.shareTests(!!(req.body as { shared?: boolean }).shared)
    res.json({ shared: store.testsShared, dir: store.testsDir })
  })
  app.get('/api/live', (_req, res) => void res.json(store.liveRuns()))

  // ── attempts: every eval run, what it changed, and whether that helped ──
  /** The attempt before this one on the same agent, which is what it's compared with. */
  const previousOf = (list: Attempt[], i: number) => list.slice(i + 1).find((a) => a.hostId === list[i]!.hostId)
  app.get('/api/attempts', (_req, res) => {
    const list = store.attempts<Attempt>(100)
    res.json(
      list.map((a, i) => {
        const prev = previousOf(list, i)
        const changes = changesBetween(prev?.snapshot, a.snapshot)
        const moves = movement(prev, a)
        return {
          id: a.id,
          at: a.at,
          note: a.note,
          host: a.host,
          hostId: a.hostId,
          source: a.source ?? 'cli',
          filter: a.filter,
          passed: a.results.filter((r) => r.pass).length,
          total: a.results.length,
          fixed: moves.filter((m) => m.change === 'fixed').map((m) => m.name),
          broke: moves.filter((m) => m.change === 'broke').map((m) => m.name),
          changed: { skills: changes.skills.map((c) => c.id), tools: changes.tools.map((c) => c.name) },
        }
      }),
    )
  })
  app.get('/api/attempts/:id', (req, res) => {
    const list = store.attempts<Attempt>(100)
    const i = list.findIndex((a) => a.id === req.params.id)
    if (i < 0) return void res.status(404).json({ error: 'No such attempt' })
    const a = list[i]!
    const prev = previousOf(list, i)
    res.json({ previous: prev?.id, changes: changesBetween(prev?.snapshot, a.snapshot), tests: movement(prev, a), results: a.results })
  })
  app.get('/api/evals/latest', (_req, res) => void res.json(store.evalBaseline() ?? null))
  app.get('/api/runs', (_req, res) => void res.json(store.listRuns<Record<string, unknown>>(40).map(({ events: _e, ...r }) => r)))
  app.get('/api/runs/:id', wrap(async (req, res) => void res.json(store.run(String(req.params.id)) ?? null)))

  // ── analytics ──
  app.get('/api/analytics', (req, res) => {
    const days = Math.min(90, Number(req.query.days) || 14)
    const source = String(req.query.source ?? 'all')
    let events = store.traffic(days)
    if (source === 'real') events = events.filter((e) => e.source !== 'simulated')
    else if (source !== 'all') events = events.filter((e) => e.source === source)
    const all = store.traffic(days)
    const counts: Record<string, number> = {}
    for (const e of all) counts[e.source] = (counts[e.source] ?? 0) + 1
    res.json({ ...aggregate(events, conn.surface, store.overrides(), days), availableSources: counts })
  })
  app.post('/api/ingest', (req, res) => {
    const events = (Array.isArray(req.body) ? req.body : [req.body]) as TrafficEvent[]
    store.appendTraffic(events.filter((e) => e && e.tool && e.ts).map((e) => ({ ...e, source: e.source ?? 'ingest' })))
    broadcast('traffic', { count: events.length })
    res.json({ ok: true, received: events.length })
  })
  app.delete('/api/traffic', (req, res) => {
    store.clearTraffic(req.query.source ? (String(req.query.source) as TrafficEvent['source']) : undefined)
    res.json({ ok: true })
  })

  // ── UI ──
  if (existsSync(join(uiDir, 'index.html'))) {
    app.use(express.static(uiDir))
    app.get(/^(?!\/api\/).*/, (_req, res) => res.sendFile(join(uiDir, 'index.html')))
  } else {
    app.get('/', (_req, res) => void res.type('text').send('UI not built. Run `npm run build`, or `npm run dev:ui` and open http://localhost:5173.'))
  }

  app.use((err: Error & { status?: number }, _req: Request, res: Response, _next: unknown) => {
    if (res.headersSent) {
      res.write(JSON.stringify({ type: 'error', message: err.message }) + '\n')
      return void res.end()
    }
    res.status(err.status ?? 500).json({ error: err.message })
  })
  return app
}

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
/** A Host header naming this machine (any port). */
export function isLocalHost(host: string | undefined) {
  if (!host) return false
  try {
    return LOCAL_HOSTNAMES.has(new URL(`http://${host}`).hostname)
  } catch {
    return false
  }
}
/** An Origin served from this machine over http (the studio itself, or the Vite dev server). */
export function isLocalOrigin(origin: string) {
  try {
    const u = new URL(origin)
    return u.protocol === 'http:' && LOCAL_HOSTNAMES.has(u.hostname)
  } catch {
    return false
  }
}

function ndjson(res: Response) {
  res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' })
  return (obj: unknown) => res.write(JSON.stringify(obj) + '\n')
}

function httpError(status: number, message: string) {
  return Object.assign(new Error(message), { status })
}

function wrap(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: (e?: unknown) => void) => void fn(req, res).catch(next)
}
