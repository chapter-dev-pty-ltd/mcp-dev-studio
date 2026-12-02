// End-to-end tests of the studio core against the real demo server over stdio.
// The model is scripted (no API key needed); everything else is real: MCP
// transport, tool execution, tracing, flags, assertions, analysis, skill lint.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { McpConnection, watchSource } from '../mcp/connection.js'
import { AgentSession, FlagTracker, type RunEvent } from '../agent/runner.js'
import type { ModelReply, Provider, Turn } from '../agent/providers.js'
import { buildProductMap } from '../analysis/surface.js'
import { lintSurface } from '../analysis/lint.js'
import { lintSkill } from '../skills/skills.js'
import { checkAssertions, type Journey } from '../eval/journeys.js'
import { Store } from '../store.js'
import { aggregate } from '../analytics/aggregate.js'
import { simulatedTraffic } from '../demo/seed.js'
import { listenFrom } from '../server/listen.js'
import { loopSkill, outdatedSkills } from '../agent/loop-skill.js'
import { checkReport } from '../eval/check.js'
import { runDigest } from '../eval/attempts.js'
import { lastResults } from '../eval/cli.js'
import express from 'express'

const demo = join(dirname(fileURLToPath(import.meta.url)), '..', 'demo', 'stdio.js')
let conn: McpConnection

before(async () => {
  conn = new McpConnection({ kind: 'stdio', command: `"${process.execPath}" "${demo}"` }, { watch: [] })
  await conn.connect()
})
after(() => conn.close())

/** A provider that replays a fixed script of tool calls, then answers. */
function scripted(steps: { name: string; args: Record<string, unknown> }[][], seen: Turn[][] = []): Provider {
  let i = 0
  const reply = (calls: { name: string; args: Record<string, unknown> }[]): ModelReply => ({
    text: calls.length ? '' : 'Done.',
    calls: calls.map((c, k) => ({ id: `call_${i}_${k}`, ...c })),
    usage: { input: 1000 + i * 200, output: 50, cacheRead: 0, cacheWrite: 0 },
    stopReason: calls.length ? 'tool_use' : 'end_turn',
    raw: null,
    model: 'scripted',
  })
  return {
    id: 'openai',
    async chat({ turns }) {
      seen.push(structuredClone(turns))
      const r = reply(steps[i] ?? [])
      i++
      return r
    },
    async json() { throw new Error('n/a') },
    async text() { return '' },
  }
}

const cfg = { provider: 'anthropic' as const, model: 'x', effort: 'low' as const, maxTurns: 8, systemPrompt: 'sys', overrides: {}, skills: [] }

test('introspects the demo surface', () => {
  assert.equal(conn.surface?.tools.length, 12)
  assert.equal(conn.surface?.server.name, 'ledgerly')
  assert.ok(conn.surface?.resources.some((r) => r.uri === 'ledgerly://plans'))
})

test('agent loop runs tools, feeds results back, and flags vague errors and retries', async () => {
  const seen: Turn[][] = []
  const p = scripted(
    [
      [{ name: 'find_customer', args: { query: 'alan' } }],
      [{ name: 'create_subscription', args: { customer_id: 'nope', plan: 'growth' } }],
      [{ name: 'create_subscription', args: { customer_id: 'nope', plan: 'growth' } }],
    ],
    seen,
  )
  const s = new AgentSession(conn, p, cfg)
  const events: RunEvent[] = []
  const sum = await s.send('Put Alan on Growth', (e) => events.push(e))
  assert.equal(sum.modelCalls, 4)
  assert.equal(sum.toolCalls, 3)
  assert.equal(sum.toolErrors, 2)
  assert.equal(sum.stopReason, 'end_turn')
  assert.equal(sum.upfrontTokens, 1000)
  const ends = events.filter((e) => e.type === 'tool_end') as Extract<RunEvent, { type: 'tool_end' }>[]
  assert.match(ends[0]!.text, /Alan Turing/)
  assert.deepEqual(ends[1]!.flags, ['vague_error'])
  assert.ok(ends[2]!.flags.includes('repeat') && ends[2]!.flags.includes('retry'))
  // The second model call saw the first tool result.
  const t = seen[1]!.at(-1)!
  assert.equal(t.role, 'tool')
  assert.match((t as Extract<Turn, { role: 'tool' }>).results[0]!.text, /cus_/)
})

test('MCP App HTML is surfaced from preview_invoice', async () => {
  const r = await conn.callTool('preview_invoice', { invoice_id: 'inv_9001' }, { source: 'sandbox', sessionId: 't' })
  assert.ok(r.ui?.html.includes('<html'))
  assert.ok(!r.text.includes('<html'), 'HTML is not fed to the model')
})

test('overrides change what the agent sees, not the server', async () => {
  const seenTools: string[][] = []
  const p: Provider = { ...scripted([]), async chat(req) { seenTools.push(req.tools.map((t) => `${t.name}:${t.description}`)); return { text: 'ok', calls: [], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, stopReason: 'end_turn', raw: null, model: 'x' } } }
  await new AgentSession(conn, p, { ...cfg, overrides: { find_customer: { description: 'OVERRIDDEN' }, search_records: { hidden: true } } }).send('hi')
  assert.ok(seenTools[0]!.includes('find_customer:OVERRIDDEN'))
  assert.ok(!seenTools[0]!.some((t) => t.startsWith('search_records')))
})

test('max turns stops a looping agent', async () => {
  const loop = Array.from({ length: 20 }, () => [{ name: 'list_customers', args: {} }])
  const s = await new AgentSession(conn, scripted(loop), { ...cfg, maxTurns: 4 }).send('loop')
  assert.equal(s.stopReason, 'max_turns')
  assert.ok((s.flags.loop ?? 0) >= 1)
})

test('product map finds the planted gaps', () => {
  const m = buildProductMap(conn.surface!)
  const sub = m.entities.find((e) => e.entity === 'subscription')!
  assert.deepEqual(sub.tools.create, ['create_subscription'])
  assert.ok(m.gaps.some((g) => g.entity === 'subscription' && g.kind === 'dead_end' && /cancelled/.test(g.detail)))
  assert.ok(m.gaps.some((g) => g.entity === 'plan' && g.kind === 'undiscoverable_id' && /ledgerly:\/\/plans/.test(g.detail)))
  assert.ok(m.journeys.some((j) => j.entity === 'subscription' && j.name.startsWith('Cancel') && !j.completable))
})

test('lint flags collisions, bloat and missing docs', () => {
  const l = lintSurface(conn.surface!)
  const has = (kind: string, tool: string) => l.some((i) => i.kind === kind && i.tools.includes(tool))
  assert.ok(l.some((i) => i.kind === 'collision' && i.tools.includes('list_customers') && i.tools.includes('find_customer')))
  assert.ok(l.some((i) => i.kind === 'collision' && i.tools.includes('send_invoice') && i.tools.includes('email_customer')))
  assert.ok(has('bloated_description', 'search_records'))
  assert.ok(has('missing_param_description', 'create_customer'))
})

test('skill lint catches tool names the server does not have', () => {
  const r = lintSkill('---\nname: x\ndescription: A skill for billing customers in ledgerly end to end.\n---\nUse `find_customer` then `refund_invoice`.', conn.surface)
  assert.deepEqual(r.referenced, ['find_customer'])
  assert.ok(r.issues.some((i) => i.severity === 'error' && /refund_invoice/.test(i.message) && i.line === 5))
  // One-word names count when the text calls them a tool.
  const named = lintSkill('---\nname: x\ndescription: A skill for billing customers in ledgerly end to end.\n---\nUse the `find` tool, then `jq` to filter.', conn.surface)
  assert.deepEqual(named.issues.filter((i) => i.severity === 'error').map((i) => i.message), ['`find` is not a tool on ledgerly'])
})

test('check lists skills, their lint, and the trigger tests they lack', () => {
  const skill = (name: string, description: string) => ({ id: `${name}/SKILL.md`, name, description, content: `---\nname: ${name}\ndescription: ${description}\n---\nUse \`find_customer\`.`, path: '', mtime: '' })
  const t = (slug: string, assertions: Journey['assertions']): Journey => ({ slug, name: slug, prompts: ['hi'], skills: ['*'], assertions, createdAt: '' })
  const r = checkReport({
    surface: conn.surface!,
    overrides: { send_invoice: { hidden: true } },
    skills: [skill('billing', 'Billing customers in ledgerly: invoices, charges and refunds.'), skill('triage', 'Helps.')],
    skillsDir: 'skills',
    journeys: [t('charge', { expectSkills: ['billing'] }), t('lookup', { forbidSkills: ['billing'] })],
    testsDir: 'tests',
  })
  assert.deepEqual(r.server.hidden, ['send_invoice'])
  assert.equal(r.server.tools, conn.surface!.tools.length - 1)
  assert.ok(!r.tools.some((i) => i.tools.includes('send_invoice')), 'hidden tools are not linted')
  assert.ok(r.tools.some((i) => i.tools.includes('search_records')))
  const [billing, triage] = r.skills
  assert.deepEqual(billing!.tests, { shouldLoad: 1, shouldNotLoad: 1 })
  assert.deepEqual(triage!.tests, { shouldLoad: 0, shouldNotLoad: 0 })
  assert.ok(triage!.issues.some((i) => /too short/.test(i.message)))
  assert.ok(!r.gaps.some((g) => g.includes('"billing"')))
  assert.equal(r.gaps.filter((g) => g.includes('"triage"')).length, 2)
})

test('a failed run digests to its calls, errors and final words', () => {
  const start = (callId: string, name: string, args: Record<string, unknown>, kind: 'server' | 'builtin' = 'server'): RunEvent => ({ type: 'tool_start', step: 1, callId, name, args, kind })
  const end = (callId: string, name: string, text: string, isError = false, kind: 'server' | 'builtin' = 'server'): RunEvent => ({ type: 'tool_end', step: 1, callId, name, durationMs: 5, isError, text, resultTokens: 10, flags: [], kind })
  const d = runDigest({
    checks: [{ name: 'calls update', pass: true, detail: 'called' }, { name: '≤ 3 tool calls', pass: false, detail: '5 calls' }],
    events: [
      start('0', 'ToolSearch', { query: 'tasks' }, 'builtin'), end('0', 'ToolSearch', '...', false, 'builtin'),
      start('1', 'update', { id: 't_103', owner: 'Tom' }), end('1', 'update', 'unknown owner Tom', true),
      start('2', 'people', {}), end('2', 'people', '[{"id":"u_42","name":"Tom Okafor"}]'),
      { type: 'model_end', step: 2, latencyMs: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, text: 'Moved it to Tom.', calls: [], stopReason: 'end_turn', model: 'm', raw: null },
    ],
  })
  assert.deepEqual(d.failed, ['≤ 3 tool calls: 5 calls'])
  assert.deepEqual(d.calls, ['update {"id":"t_103","owner":"Tom"} → ERROR unknown owner Tom', 'people {} → [{"id":"u_42","name":"Tom Okafor"}]'])
  assert.equal(d.said, 'Moved it to Tom.')
})

test('watching a server skips dependencies, and a watcher error stops watching instead of crashing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'watch-'))
  for (const d of ['src/lib', 'node_modules/zod/lib', '.git/objects', 'venv/lib']) mkdirSync(join(dir, d), { recursive: true })
  writeFileSync(join(dir, 'index.js'), '')
  const errors: string[] = []
  const ws = watchSource(dir, () => {}, (e) => errors.push(e.message))
  assert.equal(ws.length, 2, 'the folder itself and src/, not node_modules, .git or venv')
  // What Codex's sandbox does once handles run out: an async 'error' event, which used to crash eval.
  assert.doesNotThrow(() => ws[1]!.emit('error', new Error('EMFILE: too many open files, watch')))
  assert.doesNotThrow(() => ws[0]!.emit('error', new Error('again')))
  assert.deepEqual(errors, ['EMFILE: too many open files, watch'], 'reported once')
  ws.forEach((w) => w.close())
})

test('skill lint catches made-up tools by how they are used, not by a list of verbs', () => {
  const errors = (body: string) =>
    lintSkill(`---\nname: x\ndescription: A skill for billing customers in ledgerly end to end.\n---\n${body}`, conn.surface)
      .issues.filter((i) => i.severity === 'error')
      .map((i) => /`([^`]+)`/.exec(i.message)![1])
  // Neither starts with a known verb; both are used as tools. `mark_read` slipped past the old rule.
  assert.deepEqual(errors('Call `list_unread`, then mark it with `mark_read`.'), ['list_unread', 'mark_read'])
  assert.deepEqual(errors('Look it up with `lookup_ledger()`.'), ['lookup_ledger'])
  // Not tools: a parameter the server has, ids, and a value the skill documents for a thin server.
  assert.deepEqual(errors('Pass `customer_id` (like `cus_123` or `inv_9001`), on plan `plan_growth_m`.'), [])
  // Something the server itself names isn't made up, however it's used.
  assert.deepEqual(errors('Then use `customer_id`.'), [])
})

test('journey assertions', () => {
  const j: Journey = { slug: 'x', name: 'x', prompts: [], skills: [], createdAt: '', assertions: { expectTools: ['a'], forbidTools: ['b'], maxTurns: 2, maxTokens: 100 } }
  const base = { modelCalls: 2, toolCalls: 1, toolErrors: 0, inputTokens: 80, outputTokens: 10, cacheReadTokens: 0, totalTokens: 90, upfrontTokens: 50, latencyMs: 1, stopReason: 'end_turn', flags: {}, toolsUsed: ['a'], finalText: '' }
  assert.ok(checkAssertions({ assertions: { ...j.assertions, usesServer: false } }, base, undefined, 'srv').every((c) => c.pass))
  assert.ok(checkAssertions({ assertions: { ...j.assertions, usesServer: false } }, { ...base, toolsUsed: ['a', 'b'], totalTokens: 200 }, undefined, 'srv').filter((c) => !c.pass).length === 2)
  // usesServer is on by default and reads the host stats
  const ignored = checkAssertions(j, { ...base, toolCalls: 0, host: { id: 'claude-code', costUsd: 0, usedServer: false, skillsInstalled: [], skillsLoaded: [], otherTools: [{ name: 'Bash', count: 1, denied: 1 }], toolSearches: 0 } }, undefined, 'ledgerly')
  assert.equal(ignored[0]!.name, 'uses ledgerly')
  assert.equal(ignored[0]!.pass, false)
  assert.match(ignored[0]!.detail, /Bash \(blocked\)/)
})

test('traffic round-trips through the store and aggregates', () => {
  const store = new Store(mkdtempSync(join(tmpdir(), 'studio-')))
  store.appendTraffic(simulatedTraffic(7))
  const a = aggregate(store.traffic(7), conn.surface, {}, 7)
  assert.ok(a.totals.calls > 100)
  const sub = a.tools.find((t) => t.tool === 'create_subscription')!
  assert.ok(sub.errorRate > 0.3 && sub.retryAfterError > 0.3)
  assert.ok(a.transitions.some((t) => t.from === 'list_customers' && t.to === 'find_customer'))
  store.clearTraffic('simulated')
  assert.equal(store.traffic(7).length, 0)
})

test('proxy applies overrides to tools/list and blocks hidden tools', async () => {
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { createDemoServer } = await import('../demo/server.js')
  const { recordingPipe } = await import('../analytics/recorder.js')
  const [clientT, downT] = InMemoryTransport.createLinkedPair()
  const [upT, serverT] = InMemoryTransport.createLinkedPair()
  await createDemoServer().connect(serverT)
  const events: import('../types.js').TrafficEvent[] = []
  await recordingPipe(downT, upT, (e) => events.push(e), { sessionId: 'run-1', source: 'host', overrides: { find_customer: { description: 'OVERRIDDEN' }, search_records: { hidden: true } } })
  const client = new Client({ name: 'claude-code', version: '1' })
  await client.connect(clientT)
  const tools = (await client.listTools()).tools
  assert.equal(tools.find((t) => t.name === 'find_customer')?.description, 'OVERRIDDEN')
  assert.ok(!tools.some((t) => t.name === 'search_records'))
  await assert.rejects(client.callTool({ name: 'search_records', arguments: { query: 'x' } }), /Unknown tool/)
  await client.callTool({ name: 'find_customer', arguments: { query: 'ada' } })
  await client.close()
  assert.equal(events.length, 1)
  assert.equal(events[0]!.sessionId, 'run-1')
  assert.equal(events[0]!.source, 'host')
  assert.equal(events[0]!.client, 'claude-code')
})

test('Claude Code host: translates a real stream-json session (replayed)', async () => {
  const here = dirname(fileURLToPath(import.meta.url))
  process.env.STUDIO_CLAUDE_BIN = join(here, '..', '..', 'test', 'fake-claude.mjs')
  const { ClaudeCodeSession } = await import('../hosts/claude-code.js')
  const s = new ClaudeCodeSession({ serverName: 'ledgerly', target: { kind: 'stdio', command: 'true' }, overrides: {}, skills: [{ name: 'ledgerly-billing', content: '---\nname: ledgerly-billing\ndescription: Bill customers.\n---\nBody' }], maxTurns: 10, maxBudgetUsd: 1, setup: 'clean' })
  const events: RunEvent[] = []
  const first = await s.send('Bill Grace $1,200', (e) => events.push(e))
  const init = events.find((e) => e.type === 'host_init')
  assert.equal(init?.type === 'host_init' && init.init.serverStatus, 'connected')
  assert.equal(first.host?.usedServer, true)
  assert.deepEqual(first.host?.skillsLoaded, ['ledgerly-billing'])
  assert.equal(first.host?.toolSearches, 1)
  assert.equal(first.toolCalls, 4)
  assert.deepEqual(first.toolsUsed, ['find_customer', 'create_invoice', 'preview_invoice', 'send_invoice'])
  assert.ok(first.host!.costUsd > 0.1 && first.host!.costUsd < 0.2)
  assert.ok(first.upfrontTokens > 10_000, 'upfront = Claude Code context before the prompt')
  assert.match(first.finalText, /Grace Hopper/)
  const preview = events.find((e) => e.type === 'tool_end' && e.name === 'preview_invoice')
  assert.ok(preview?.type === 'tool_end' && preview.ui?.html.includes('<html'))
  assert.ok(preview?.type === 'tool_end' && !preview.text.includes('<html'))
  const skill = events.find((e) => e.type === 'tool_start' && e.kind === 'skill')
  assert.ok(skill)
  // Second turn: per-turn summary, cumulative session summary.
  const second = await s.send('again')
  assert.equal(second.toolCalls, 4)
  assert.equal(s.summary.toolCalls, 8)
  await s.close()
  delete process.env.STUDIO_CLAUDE_BIN
})

test('prefill: references come from real responses, free fields are made up', async () => {
  const { planPrefill, extractValues } = await import('../analysis/prefill.js')
  const tools = conn.surface!.tools
  const listed = await conn.callTool('list_customers', {}, { source: 'sandbox', sessionId: 'manual' })
  const samples = [{ tool: 'list_customers', at: new Date().toISOString(), args: {}, text: listed.text, source: 'sandbox' as const }]

  // Nothing known yet: the id stays empty and the plan names the lister.
  const cold = planPrefill('get_customer', { tools, samples: [], traffic: [] })!
  assert.equal(cold.fields.customer_id!.kind, 'ref')
  assert.equal(cold.fields.customer_id!.value, undefined)
  assert.equal(cold.fields.customer_id!.lookup?.tool, 'list_customers')
  assert.equal(cold.fields.customer_id!.lookup?.ready, true)

  // After list_customers: real ids, labelled with the customer's name.
  const warm = planPrefill('create_invoice', { tools, samples, traffic: [] })!
  const id = warm.fields.customer_id!
  assert.match(String(id.value), /^cus_/)
  assert.ok(id.candidates.some((c) => c.label === 'Ada Lovelace'))
  assert.ok(!id.candidates.some((c) => c.value.includes('@')), 'emails are not customer ids')
  // Free fields: required ones are invented, optional ones only hint.
  assert.equal(warm.fields.line_items!.kind, 'free')
  assert.deepEqual(warm.fields.line_items!.value, [])
  assert.equal(warm.fields.due_days!.value, undefined)

  // An id that worked before beats one that was merely listed.
  const traffic = [{ ts: new Date().toISOString(), source: 'host' as const, sessionId: 's', tool: 'get_customer', args: { customer_id: 'cus_rv2' }, durationMs: 1, isError: false, resultChars: 1, resultTokens: 1 }]
  const proven = planPrefill('email_customer', { tools, samples, traffic })!.fields.customer_id!
  assert.equal(proven.value, 'cus_rv2')
  assert.equal(proven.candidates[0]!.proven, true)

  // Servers that answer in prose (not JSON) still yield values.
  const prose = extractValues('89f9bc4b-6563-4095-a8f3-15a2eaa55f43: "Event checklist", 1 asset\n- website (acme/website)\nOnly one project, so project can be left out.')
  assert.ok(prose.some((f) => f.value === '89f9bc4b-6563-4095-a8f3-15a2eaa55f43' && f.idLike && f.label === 'Event checklist'))
  assert.ok(prose.some((f) => f.value === 'website') && prose.some((f) => f.value === 'acme/website'))
  assert.ok(!prose.some((f) => /^Only/.test(f.value)))
})

test('prefill: made-up values follow the schema', async () => {
  const { invent } = await import('../analysis/prefill.js')
  assert.equal(invent('maxTurns', { type: 'integer', maximum: 3 }, 'run', true)!.value, 3)
  assert.equal(invent('limit', { type: 'integer' }, 'x', true)!.value, 5)
  assert.equal(invent('page', { type: 'integer' }, 'x', true)!.value, 1)
  assert.equal(invent('sort', { type: 'string', enum: ['newest', 'oldest'] }, 'x', true)!.value, 'newest')
  assert.equal(invent('sort', { type: 'string', enum: ['newest'] }, 'x', false), undefined)
  assert.equal(invent('email', { type: 'string' }, 'x', true)!.value, 'test@example.com')
  assert.match(String(invent('since', { type: 'string', description: 'YYYY-MM-DD' }, 'x', true)!.value), /^\d{4}-\d{2}-\d{2}$/)
  assert.equal(invent('count', { type: 'integer', default: 7 }, 'x', true)!.value, 7)
})

test('discover: declared servers, workspace packages, and only safe ones auto-connect', async () => {
  const { writeFileSync, mkdirSync } = await import('node:fs')
  const { discover, autoPick } = await import('../discover.js')
  const root = mkdtempSync(join(tmpdir(), 'studio-discover-'))
  const w = (p: string, s: string) => (mkdirSync(dirname(join(root, p)), { recursive: true }), writeFileSync(join(root, p), s))
  // A monorepo: one stdio server declared in .mcp.json, one remote, and an HTTP server package.
  w('.mcp.json', JSON.stringify({ mcpServers: { tasks: { command: 'node', args: ['./mcp/index.js'], env: { TOKEN: '${STUDIO_TEST_UNSET:-dev}' } }, prod: { type: 'http', url: 'https://example.com/mcp' } } }))
  w('package.json', JSON.stringify({ name: 'mono', workspaces: ['packages/*'] }))
  w('packages/api/package.json', JSON.stringify({ name: '@acme/api', scripts: { dev: 'tsx watch src/index.ts' }, dependencies: { '@modelcontextprotocol/sdk': '^1' } }))
  w('packages/api/src/index.ts', "import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'\nconst port = process.env.PORT ? Number(process.env.PORT) : 3999\napp.post('/mcp', h)\napp.listen(port)\n")
  w('packages/web/package.json', JSON.stringify({ name: 'web', dependencies: { react: '^19' } }))
  w('tools/py/pyproject.toml', '[project]\nname = "py-tools"\ndependencies = ["mcp[cli]>=1.2"]\n[project.scripts]\npy-tools = "py_tools:main"\n')

  const list = await discover(root)
  const by = (n: string) => list.find((c) => c.name === n)
  assert.equal(by('tasks')?.target.kind, 'stdio')
  assert.deepEqual((by('tasks')?.target as { env?: Record<string, string> }).env, { TOKEN: 'dev' })
  assert.equal(by('prod')?.local, false)
  const api = by('@acme/api')!
  assert.equal(api.target.kind === 'http' && api.target.url, 'http://localhost:3999/mcp')
  assert.equal(api.running, false)
  assert.equal(api.start?.command, 'npm run -s dev')
  assert.equal(by('web'), undefined)
  assert.equal(list.at(-1)?.name, 'prod', 'remote servers sort last')
  // Exactly one declared local stdio server: safe to start without asking.
  assert.equal(autoPick(list)?.name, 'tasks')
  // A guessed command or a remote server never auto-connects.
  assert.equal(autoPick(list.filter((c) => c.name !== 'tasks')), undefined)
})

test('store: the saved server is portable and keeps secrets out of server.json', async () => {
  const { readFileSync } = await import('node:fs')
  const project = mkdtempSync(join(tmpdir(), 'studio-saved-'))
  const store = new Store(join(project, '.mcp-dev-studio'))
  store.saveServer({ name: 'api', target: { kind: 'http', url: 'http://localhost:3001/mcp', headers: { Authorization: 'Bearer abc' } }, start: { command: 'pnpm dev', cwd: join(project, 'packages/api') } })
  const file = readFileSync(join(project, '.mcp-dev-studio', 'server.json'), 'utf8')
  assert.ok(!file.includes('abc') && file.includes('"packages/api"'))
  const back = store.savedServer()!
  assert.deepEqual(back.target, { kind: 'http', url: 'http://localhost:3001/mcp', headers: { Authorization: 'Bearer abc' } })
  assert.equal(back.start?.cwd, join(project, 'packages/api'))
  store.saveServer({ target: { kind: 'stdio', command: 'node server.js', cwd: project } })
  assert.deepEqual(store.savedServer()?.target, { kind: 'stdio', command: 'node server.js', cwd: project })
  assert.deepEqual(Object.keys(store.secrets().server ?? {}), ['http://localhost:3001/mcp'], 'switching back to the HTTP server keeps its token')
})

test('the API refuses other sites: DNS rebinding hosts and cross-origin posts', async () => {
  const { isLocalHost, isLocalOrigin } = await import('../server/app.js')
  for (const h of ['localhost:4300', '127.0.0.1:4300', '[::1]:4300', 'localhost']) assert.equal(isLocalHost(h), true, h)
  for (const h of ['evil.example:4300', 'localhost.evil.example', '127.0.0.1.nip.io:4300', undefined]) assert.equal(isLocalHost(h), false, String(h))
  for (const o of ['http://localhost:4300', 'http://127.0.0.1:5173']) assert.equal(isLocalOrigin(o), true, o)
  for (const o of ['https://evil.example', 'http://evil.example', 'null', 'https://localhost.evil.example']) assert.equal(isLocalOrigin(o), false, o)
})

test('store watch: file changes map to UI areas; live runs expire', async () => {
  const { areaOf } = await import('../store-watch.js')
  assert.equal(areaOf('journeys/invoice.json'), 'tests')
  assert.equal(areaOf('evals/tests/invoice.json'), 'results')
  assert.equal(areaOf('evals/latest.json'), 'results')
  assert.equal(areaOf('live/123.json'), 'live')
  assert.equal(areaOf('overrides.json'), 'overrides')
  assert.equal(areaOf('traffic/2026-11-30.ndjson'), 'traffic')
  assert.equal(areaOf('secrets.json'), undefined)
  const store = new Store(mkdtempSync(join(tmpdir(), 'studio-live-')))
  const at = (msAgo: number) => new Date(Date.now() - msAgo).toISOString()
  const base = { source: 'cli' as const, host: 'Claude Code', startedAt: at(0), tests: [] }
  store.writeLive({ ...base, id: 'running', updatedAt: at(1000), done: false })
  store.writeLive({ ...base, id: 'just-finished', updatedAt: at(60_000), done: true })
  store.writeLive({ ...base, id: 'old', updatedAt: at(11 * 60_000), done: true })
  store.writeLive({ ...base, id: 'dead', updatedAt: at(31 * 60_000), done: false })
  assert.deepEqual(store.liveRuns().map((r) => r.id).sort(), ['just-finished', 'running'])
})

test('hidden by default; tests can be shared in the repo and made private again', async () => {
  const { existsSync, readdirSync } = await import('node:fs')
  const { Workspace } = await import('../workspace.js')
  const home = process.env.HOME
  process.env.HOME = mkdtempSync(join(tmpdir(), 'studio-home-'))
  try {
    const project = mkdtempSync(join(tmpdir(), 'studio-repo-'))
    const ws = new Workspace(project)
    assert.ok(ws.store.root.startsWith(process.env.HOME), 'data lives in the home folder')
    ws.store.saveJourney('a', { slug: 'a', name: 'A', prompts: ['hi'], skills: ['*'], assertions: {}, createdAt: '' })
    assert.deepEqual(readdirSync(project), [], 'nothing is written into the repo')

    ws.shareTests(true)
    assert.ok(existsSync(join(project, '.mcp-dev-studio', 'tests', 'a.json')) && existsSync(join(project, '.mcp-dev-studio', 'README.md')))
    assert.equal(ws.store.journeys().length, 1)
    // A teammate opening the same repo sees the shared tests.
    assert.equal(new Workspace(project).store.journeys().length, 1)

    ws.shareTests(false)
    assert.deepEqual(readdirSync(project), [], 'making them private leaves the repo as it was')
    assert.equal(ws.store.journeys().length, 1)
  } finally {
    process.env.HOME = home
  }
})

test('names from requests cannot climb out of the store', async () => {
  const { safeName } = await import('../store.js')
  for (const ok of ['invoice-grace', '20261129T222203-b4a174', 'a.b_c']) assert.equal(safeName(ok), ok)
  for (const bad of ['../secrets', '..', 'a/b', '/etc/passwd', '', '.hidden', 'x\\..\\y']) assert.throws(() => safeName(bad), bad)
  const store = new Store(mkdtempSync(join(tmpdir(), 'studio-safe-')))
  assert.throws(() => store.saveJourney('../../evil', {}))
  assert.throws(() => store.run('../secrets'))
})

test('the studio skips a port that is already taken', async () => {
  const first = await listenFrom(() => express(), 47300)
  assert.ok(first)
  const second = await listenFrom(() => express(), first.port)
  assert.ok(second)
  assert.notEqual(second.port, first.port)
  first.server.close()
  second.server.close()
})

test('looping means stuck, not busy', () => {
  const busy = new FlagTracker()
  const done = [101, 102, 103].map((id) => busy.flags('complete', { todo: String(id) }, false, '{}', 10))
  assert.deepEqual(done, [[], [], []])
  const stuck = new FlagTracker()
  const same = [1, 2, 3].map(() => stuck.flags('get_items', {}, false, '[]', 10))
  assert.ok(!same[1]!.includes('loop') && same[2]!.includes('loop'))
  const failing = new FlagTracker()
  const tries = ['a', 'b', 'c'].map((todo) => failing.flags('complete', { todo }, true, 'Error: not found', 10))
  assert.ok(!tries[1]!.includes('loop') && tries[2]!.includes('loop'))
})

test('loop skill describes how to write tests that can fail', () => {
  const text = loopSkill({ store: '.mcp-dev-studio', skills: 'skills', tests: '.mcp-dev-studio/journeys', server: 'todos' })
  assert.match(text, /^---\nname: mcp-dev-studio\ndescription: .+\n---\n/)
  for (const s of ['Ask the way a person would', 'overlapping tools', 'expectSkills', 'forbidSkills', 'passes on its first run']) assert.ok(text.includes(s), s)
  assert.ok(text.includes('against todos') && text.includes('`skills/`'))
})

test('eval notices a loop skill written by an older version', () => {
  const dir = mkdtempSync(join(tmpdir(), 'skill-'))
  const put = (sub: string, text: string) => {
    mkdirSync(join(dir, sub), { recursive: true })
    writeFileSync(join(dir, sub, 'SKILL.md'), text)
  }
  const args = { store: 's', skills: 'skills', tests: 't', server: 'x' }
  put('.claude/skills/mcp-dev-studio', loopSkill({ ...args, version: '0.1.1' }))
  put('.agents/skills/mcp-dev-studio', loopSkill(args)) // 0.1.0 wrote no stamp
  assert.deepEqual(outdatedSkills(dir, '0.1.1'), [join('.agents/skills/mcp-dev-studio', 'SKILL.md')])
  assert.equal(outdatedSkills(dir, '0.2.0').length, 2)
  assert.equal(outdatedSkills(dir, '0.1.0').length, 1) // a newer skill than the CLI isn't nagged about
})

test('loop skill follows the person instead of prescribing a process', () => {
  const text = loopSkill({ store: 's', skills: 'skills', tests: 't', server: 'todos' })
  const lead = text.indexOf('## Follow their lead')
  assert.ok(lead > -1 && lead < text.indexOf('## What you can do'), 'their request comes first')
  // Firm lines stay.
  for (const s of ['Never test against a production server', 'forge credentials', 'tell them which ones and wait for their OK']) assert.ok(text.includes(s), s)
  // No mandatory interview, blanket defaults or fixed loop.
  for (const s of ['wait for the answers', 'hide every tool', '## The loop', 'about five attempts']) assert.ok(!text.includes(s), s)
  for (const s of ['check --json', 'eval --json', 'npx @chapterdev/mcp-dev-studio <command>', '`open`']) assert.ok(text.includes(s), s)
  assert.ok(text.includes("what the server does") && text.includes('reports success when nothing changed'), 'server behaviour is something it can change')
})

test('loop skill uses the agent it runs in, not a which-agent question', () => {
  const text = loopSkill({ store: 's', skills: 'skills', tests: 't', server: 'todos' })
  assert.ok(text.includes("the agent you're running in"), 'defaults to the current agent')
  assert.ok(!text.includes('otherwise both'), 'no both-agents default')
})

test('lastResults reads why tests failed from disk, without running anything', () => {
  const store = new Store(mkdtempSync(join(tmpdir(), 'studio-last-')))
  const journey = (slug: string): Journey => ({ slug, name: slug, prompts: ['hi'], skills: ['*'], assertions: {}, createdAt: '' })
  for (const slug of ['passes', 'fails', 'never-run']) store.saveJourney(slug, journey(slug))
  const trial = (pass: boolean, runId: string) => ({ index: 0, pass, runId, durationMs: 1, summary: {} as never, checks: [{ name: 'judge', pass, detail: pass ? 'ok' : 'gave the set link, not the video' }] })
  const result = (slug: string, trials: ReturnType<typeof trial>[]) => ({ slug, name: slug, host: 'claude-code', pass: trials.every((t) => t.pass), rates: { total: trials.length, usedServer: trials.length, passed: trials.filter((t) => t.pass).length }, trials, summary: {}, costUsd: 0, checks: [], durationMs: 1, at: '2026-12-02T00:00:00Z' })
  store.saveJourneyResult('passes', result('passes', [trial(true, 'r1')]))
  store.saveJourneyResult('fails', result('fails', [trial(true, 'r2'), trial(false, 'r3')]))
  // The saved result has no events; the transcript does, and the digest is built from it.
  store.saveRun('r3', { events: [
    { type: 'tool_start', step: 1, callId: 'c1', name: 'get_demo', args: { id: 'set-1' }, kind: 'server' },
    { type: 'tool_end', step: 1, callId: 'c1', name: 'get_demo', durationMs: 1, isError: true, text: 'No demo set-1 here.', resultTokens: 5, flags: [], kind: 'server' },
  ] })

  const all = lastResults(store)
  assert.deepEqual(all.map((t) => t.slug).sort(), ['fails', 'never-run', 'passes'])
  assert.ok(all.some((t) => 'notRun' in t && t.slug === 'never-run'))

  const failing = lastResults(store, { failed: true })
  assert.equal(failing.length, 1)
  const t = failing[0]!
  assert.ok(!('notRun' in t))
  assert.equal(t.rates.passed, 1)
  assert.equal(t.failures[0]!.detail, 'gave the set link, not the video')
  assert.equal(t.failedRuns!.length, 1)
  assert.match(t.failedRuns![0]!.calls[0]!, /get_demo .*ERROR No demo set-1 here/)
  assert.ok(t.failedRuns![0]!.transcript.endsWith('runs/r3.json'))
})
