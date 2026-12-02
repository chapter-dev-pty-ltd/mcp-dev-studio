// Every saved test, run N times in the real host. Results are rates, because
// agents vary: did it reach for your server, load the right skill, get it right?
import { useEffect, useState } from 'react'
import { useApp } from '../lib/state'
import { api, fmt, stream, type Journey, type JourneyResult, type LiveRun, type RunEvent, type SkillWithLint, type TrialResult } from '../lib/api'
import { Button, Code, Modal, Spinner, cx, inputCls } from '../components/ui'
import { AgentTurn, groupEvents } from './Trace'
import { History } from './History'

type Test = Journey & { last?: JourneyResult & { at: string; draft?: boolean }; missingSkills?: string[] }
interface Live {
  events: RunEvent[][]
  trials: (TrialResult | undefined)[]
  result?: JourneyResult
}

export const blank = (trials: number): Journey => ({ slug: '', name: '', prompts: [''], skills: ['*'], trials, assertions: {}, createdAt: '' })

export function Tests() {
  const { state, toast, handoff, setHandoff, go, ticks, live: outside, refresh } = useApp()
  const server = state?.surface?.server.name ?? 'your server'
  const [tests, setTests] = useState<Test[]>([])
  const [skills, setSkills] = useState<SkillWithLint[]>([])
  const [open, setOpen] = useState<string>()
  const [editing, setEditing] = useState<Journey | null>(null)
  const [live, setLive] = useState<Record<string, Live>>({})
  const [running, setRunning] = useState<string[]>([])

  const load = async () => {
    const [t, s] = await Promise.all([api.get<Test[]>('/api/journeys'), api.get<{ skills: SkillWithLint[] }>('/api/skills')])
    setTests(t)
    setSkills(s.skills)
  }
  useEffect(() => {
    void load()
    if (handoff?.testDraft) {
      const d = handoff.testDraft
      setEditing({ ...blank(state?.settings.trials ?? 3), name: d.prompts[0]!.slice(0, 70), prompts: d.prompts, skills: d.skills.length ? d.skills : ['*'], assertions: { expectTools: d.tools, maxTurns: d.turns + 4, judge: 'The request was fully completed, as shown by the tool results.' } })
      setHandoff(null)
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  // Tests and results written by anyone else (Claude in a terminal, CI) show up as they land.
  useEffect(() => {
    if (ticks.tests || ticks.results || ticks.skills) void load()
  }, [ticks.tests, ticks.results, ticks.skills]) // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (t: Test) => {
    setOpen(t.slug)
    setRunning((r) => [...r, t.slug])
    setLive((l) => ({ ...l, [t.slug]: { events: [], trials: [] } }))
    try {
      await stream(`/api/journeys/${t.slug}/run`, {}, (l: { trial?: number; event?: RunEvent; type?: string; result?: TrialResult & JourneyResult }) =>
        setLive((all) => {
          const cur = all[t.slug] ?? { events: [], trials: [] }
          if (l.event && l.trial !== undefined) {
            const ev = [...cur.events]
            ev[l.trial] = [...(ev[l.trial] ?? []), l.event]
            return { ...all, [t.slug]: { ...cur, events: ev } }
          }
          if (l.type === 'trial_end' && l.trial !== undefined) {
            const tr = [...cur.trials]
            tr[l.trial] = l.result as TrialResult
            return { ...all, [t.slug]: { ...cur, trials: tr } }
          }
          if (l.type === 'journey_result') return { ...all, [t.slug]: { ...cur, result: l.result as JourneyResult } }
          return all
        }),
      )
      await load()
    } catch (e) {
      toast((e as Error).message, 'bad')
    } finally {
      setRunning((r) => r.filter((x) => x !== t.slug))
    }
  }
  const runAll = async () => {
    for (const t of tests) await run(t)
  }
  const save = async (j: Journey) => {
    if (!j.name.trim()) return toast('Give it a name', 'bad')
    const saved = await api.post<Test>('/api/journeys', { ...j, prompts: j.prompts.filter((p) => p.trim()) })
    setEditing(null)
    await load()
    setOpen(saved.slug)
  }
  const remove = async (slug: string) => {
    await api.del(`/api/journeys/${slug}`)
    setEditing(null)
    await load()
  }

  const groups: { title: string; tests: Test[]; skill?: string }[] = [
    { title: `${server} tasks`, skill: undefined, tests: tests.filter((t) => !t.skill) },
    ...[...new Set(tests.flatMap((t) => (t.skill ? [t.skill] : [])))].map((k) => ({ title: `Skill: ${k}`, skill: k, tests: tests.filter((t) => t.skill === k) })),
  ].filter((g) => g.tests.length || !g.skill)
  // Uses the server saved in .mcp-dev-studio/server.json.
  const cmd = state?.connection.demo ? 'npx @chapterdev/mcp-dev-studio eval --demo' : 'npx @chapterdev/mcp-dev-studio eval'
  const failing = tests.filter((t) => t.last && !t.last.draft && !t.last.pass)

  return (
    <div className="h-full overflow-auto">
      <div className="mx-auto max-w-3xl px-8 pt-14 pb-24">
        <div className="flex items-center gap-3">
          <h1 className="text-[28px] font-semibold tracking-tight">Tests</h1>
          <div className="ml-auto flex gap-2">
            {state?.tests.canShare && (
              <Share
                shared={state.tests.shared}
                count={tests.length}
                onChange={async (shared) => {
                  await api.post('/api/tests/share', { shared })
                  await refresh()
                  toast(shared ? 'Tests moved into the repo. Commit them to share.' : 'Tests moved back to your machine')
                }}
              />
            )}
            {failing.length > 0 && <AgentPrompt prompt={agentPrompt(failing, tests.length, server, state?.project ?? '', cmd)} />}
            <Button variant="ghost" onClick={() => setEditing(blank(state?.settings.trials ?? 3))}>New test</Button>
            <Button variant="primary" onClick={() => void runAll()} disabled={!tests.length || running.length > 0}>
              {running.length ? <Spinner /> : null} Run all
            </Button>
          </div>
        </div>

        {/* Only the newest run from outside the UI: an older finished one would just repeat what's below. */}
        {outside[0] && <OutsideRun key={outside[0].id} run={outside[0]} />}

        {groups.map((g) => (
          <section key={g.title} className="mt-10">
            <div className="flex items-baseline">
              <h2 className="text-sm font-medium text-faint">{g.title}</h2>
              {g.skill && (
                <button onClick={() => go('skills', { skill: skills.find((s) => s.name === g.skill)?.id })} className="ml-auto text-xs text-faint hover:text-fg">
                  Edit skill →
                </button>
              )}
            </div>
            <div className="mt-3 divide-y divide-line border-y border-line">
              {g.tests.map((t) => (
                <Row key={t.slug} t={t} live={live[t.slug]} away={outside[0] && !outside[0].done ? outside[0].tests.find((x) => x.slug === t.slug && x.state !== 'done') : undefined} running={running.includes(t.slug)} open={open === t.slug} server={server} onToggle={() => setOpen(open === t.slug ? undefined : t.slug)} onRun={() => void run(t)} onEdit={() => setEditing(t)} />
              ))}
              {!g.tests.length && <div className="py-8 text-center text-sm text-faint">No tests yet. Have a conversation in the Playground and choose “Save as test”.</div>}
            </div>
          </section>
        ))}

        <History />

        <div className="mt-12">
          <h2 className="text-sm font-medium text-faint">Run in CI</h2>
          <pre className="mono mt-2 overflow-x-auto rounded-xl bg-raised px-4 py-3 text-[13px] text-muted">{cmd}</pre>
          <p className="mt-2 text-xs text-faint">Same tests, printed as a table with token diffs, and followed live on this page while it runs. Exits non-zero on failure. Add --json for a machine-readable result.</p>
        </div>
      </div>

      {editing && <Editor test={editing} tools={state?.surface?.tools.map((t) => t.name) ?? []} skills={skills} server={server} onSave={save} onDelete={editing.slug ? () => void remove(editing.slug) : undefined} onClose={() => setEditing(null)} />}
    </div>
  )
}

function Row({ t, live, away, running, open, server, onToggle, onRun, onEdit }: { t: Test; live?: Live; away?: LiveRun['tests'][number]; running: boolean; open: boolean; server: string; onToggle: () => void; onRun: () => void; onEdit: () => void }) {
  const [view, setView] = useState(0)
  const results = live ? live.trials : (t.last?.trials ?? [])
  const result = live?.result ?? (live ? undefined : t.last)
  // As many dots as runs, so a finished one-run result doesn't read as 1 of 3.
  const n = live ? Math.max(t.trials ?? 3, results.length) : results.length || (t.trials ?? 3)
  const done = results.filter(Boolean) as TrialResult[]
  const used = done.filter((r) => r.summary.host?.usedServer || r.summary.toolCalls > 0).length
  const passed = done.filter((r) => r.pass).length
  const skill = t.assertions.expectSkills?.[0] ?? t.assertions.forbidSkills?.[0]
  const loaded = skill ? done.filter((r) => r.summary.host?.skillsLoaded.includes(skill)).length : 0
  const fails = new Map<string, number>()
  for (const r of done) for (const c of r.checks.filter((c) => !c.pass)) fails.set(`${c.name} — ${c.detail}`, (fails.get(`${c.name} — ${c.detail}`) ?? 0) + 1)
  return (
    <div>
      <button onClick={onToggle} className="flex w-full items-start gap-3 py-3.5 text-left">
        <div className="mt-1.5 flex w-14 shrink-0 gap-0.5">
          {away
            ? // Running from the terminal right now: follow it instead of showing the last result.
              Array.from({ length: away.total }, (_, i) => <span key={i} className={cx('size-2.5 rounded-full', away.trials[i] === undefined ? (away.state === 'running' && i === away.trials.length ? 'bg-warn pulse' : 'bg-line') : away.trials[i] ? 'bg-good' : 'bg-bad')} />)
            : Array.from({ length: n }, (_, i) => {
                const r = results[i]
                return <span key={i} className={cx('size-2.5 rounded-full', !r ? (running ? 'bg-line-strong pulse' : 'bg-line') : r.pass ? 'bg-good' : 'bg-bad', !live && r && 'opacity-60')} />
              })}
        </div>
        <span className="min-w-0 flex-1">
          {t.skill ? (
            <>
              <span className="block font-medium">“{t.prompts[0]}”</span>
              <span className="block text-sm text-faint">{t.assertions.expectSkills?.length ? 'should load' : 'shouldn’t load'} {t.skill}</span>
            </>
          ) : (
            <>
              <span className="block font-medium">{t.name}</span>
              <span className="block truncate text-sm text-faint">“{t.prompts.join(' → ')}”</span>
            </>
          )}
          {t.missingSkills && (
            <span className="mt-1 block text-xs text-warn">
              This project has no skill named {t.missingSkills.join(' or ')}, so this test can’t catch a skill problem.
            </span>
          )}
          {away ? (
            <span className="mt-1 block text-xs text-faint">{away.state === 'running' ? 'Running in the terminal…' : 'Waiting to run in the terminal'}</span>
          ) : done.length > 0 && (
            <span className="mt-1 block text-xs text-faint">
              <span className={passed === done.length ? 'text-good' : passed ? 'text-warn' : 'text-bad'}>passed {passed}/{done.length}</span>
              {t.assertions.usesServer !== false && <> · used {server} {used}/{done.length}</>}
              {skill && <> · {t.assertions.expectSkills?.length ? 'loaded' : 'skipped'} {skill} {t.assertions.expectSkills?.length ? loaded : done.length - loaded}/{done.length}</>}
              {result?.costUsd ? ` · ${fmt.usd(result.costUsd)}` : ''}
              {!live && t.last ? ` · ${fmt.ago(t.last.at)}` : ''}
            </span>
          )}
        </span>
      </button>
      {open && (
        <div className="enter space-y-4 pb-6 pl-[68px]">
          {fails.size > 0 && (
            <ul className="space-y-1 text-sm">
              {[...fails.entries()].sort((a, b) => b[1] - a[1]).map(([f, k]) => (
                <li key={f} className="flex gap-2">
                  <span className="text-bad">✕</span>
                  <span className="text-muted">{f}</span>
                  <span className="text-faint">{k}/{done.length}</span>
                </li>
              ))}
            </ul>
          )}
          {done.length > 0 && !fails.size && <div className="text-sm text-good">✓ Every check passed in every run.</div>}
          {live?.events.length ? (
            <div className="rounded-2xl border border-line p-5">
              <div className="mb-3 flex gap-1 text-xs">
                {live.events.map((_, k) => (
                  <button key={k} onClick={() => setView(k)} className={cx('h-6 w-7 rounded-md', view === k ? 'bg-hover text-fg' : 'text-faint hover:text-muted')}>{k + 1}</button>
                ))}
              </div>
              {groupEvents(live.events[view] ?? []).turns.map((turn, i) => (
                <div key={i} className="space-y-3">
                  {live.events[view]!.filter((e) => e.type === 'turn_start').length > 1 && <div className="text-sm text-faint">“{turn.prompt}”</div>}
                  <AgentTurn turn={turn} running={running && !live.trials[view]} compact server={server} skills={(t.assertions.expectSkills ?? []).map((name) => ({ name, description: '' }))} expectSkills={t.assertions.expectSkills} />
                </div>
              ))}
              {live.trials[view]?.verdict && <div className="mt-3 text-xs text-faint">Judge: {live.trials[view]!.verdict!.reason}</div>}
            </div>
          ) : null}
          <div className="flex gap-2">
            <Button size="sm" onClick={onRun} disabled={running}>{running ? <Spinner /> : 'Run'}</Button>
            <Button size="sm" variant="ghost" onClick={onEdit}>Edit</Button>
          </div>
        </div>
      )}
    </div>
  )
}

export function Editor({ test, tools, skills, server, onSave, onDelete, onClose }: { test: Journey; tools: string[]; skills: SkillWithLint[]; server: string; onSave: (j: Journey) => void; onDelete?: () => void; onClose: () => void }) {
  const [j, setJ] = useState(test)
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', k)
    return () => window.removeEventListener('keydown', k)
  }, [onClose])
  const set = (a: Partial<Journey['assertions']>) => setJ({ ...j, assertions: { ...j.assertions, ...a } })
  const chips = (all: string[], value: string[], onChange: (v: string[]) => void, tone: 'good' | 'bad' | 'accent') => (
    <div className="mt-2 flex flex-wrap gap-1.5">
      {all.map((t) => {
        const on = value.includes(t)
        return (
          <button key={t} onClick={() => onChange(on ? value.filter((x) => x !== t) : [...value, t])} className={cx('mono rounded-full border px-2.5 py-0.5 text-xs', on ? (tone === 'good' ? 'border-good/50 bg-good-soft text-good' : tone === 'bad' ? 'border-bad/50 bg-bad-soft text-bad' : 'border-accent/50 bg-accent-soft text-accent') : 'border-line text-faint hover:text-muted')}>
            {t}
          </button>
        )
      })}
    </div>
  )
  const n = j.trials ?? 3
  return (
    <>
      <div className="fixed inset-0 z-30 bg-black/20" onClick={onClose} />
      <aside className="enter fixed inset-y-0 right-0 z-40 flex w-[560px] max-w-full flex-col border-l border-line-strong bg-bg" style={{ boxShadow: 'var(--shadow)' }}>
        <div className="flex items-center px-7 pt-6">
          <input value={j.name} onChange={(e) => setJ({ ...j, name: e.target.value })} placeholder="Test name" className="min-w-0 flex-1 bg-transparent text-lg font-semibold outline-none placeholder:text-faint" />
          <button onClick={onClose} className="flex size-8 items-center justify-center rounded-lg text-xl text-muted hover:bg-hover hover:text-fg">×</button>
        </div>
        <div className="flex-1 space-y-8 overflow-auto px-7 pt-6 pb-10">
          <section>
            <h3 className="text-sm font-medium">The user says</h3>
            <p className="mt-1 text-xs text-faint">Phrase it like a real user. Don’t name your server or skill: the point is whether Claude finds them.</p>
            {j.prompts.map((p, i) => (
              <textarea key={i} value={p} rows={2} onChange={(e) => setJ({ ...j, prompts: j.prompts.map((x, k) => (k === i ? e.target.value : x)) })} className={cx(inputCls, 'mt-2 resize-y')} placeholder={i ? 'Then…' : 'e.g. did Grace ever pay us?'} />
            ))}
            <button onClick={() => setJ({ ...j, prompts: [...j.prompts, ''] })} className="mt-1.5 text-xs text-faint hover:text-fg">+ follow-up message</button>
          </section>
          <section>
            <h3 className="text-sm font-medium">It passes if</h3>
            <label className="mt-2 flex items-center gap-2.5 text-sm">
              <input type="checkbox" checked={j.assertions.usesServer !== false} onChange={(e) => set({ usesServer: e.target.checked })} />
              It uses {server}
            </label>
            <textarea value={j.assertions.judge ?? ''} onChange={(e) => set({ judge: e.target.value || undefined })} rows={2} className={cx(inputCls, 'mt-3 resize-y')} placeholder="…and this is true (graded against tool results), e.g. “A $1,200 invoice was sent to Grace”" />
          </section>
          {skills.length > 0 && (
            <section>
              <h3 className="text-sm font-medium">Must load skill</h3>
              {chips(skills.map((s) => s.name), j.assertions.expectSkills ?? [], (v) => set({ expectSkills: v }), 'accent')}
            </section>
          )}
          <section>
            <h3 className="text-sm font-medium">Must call</h3>
            {chips(tools, j.assertions.expectTools ?? [], (v) => set({ expectTools: v }), 'good')}
          </section>
          <section>
            <h3 className="text-sm font-medium">Must never call</h3>
            {chips(tools, j.assertions.forbidTools ?? [], (v) => set({ forbidTools: v }), 'bad')}
          </section>
          <section className="grid grid-cols-3 gap-4">
            <label className="text-sm">
              <span className="font-medium">Runs</span>
              <input type="number" min={1} max={10} className={cx(inputCls, 'mt-2')} value={n} onChange={(e) => setJ({ ...j, trials: Math.max(1, Number(e.target.value) || 1) })} />
            </label>
            <label className="text-sm">
              <span className="font-medium">Must pass</span>
              <input type="number" min={1} max={n} className={cx(inputCls, 'mt-2')} value={j.assertions.minPasses ?? n} onChange={(e) => set({ minPasses: Math.min(n, Math.max(1, Number(e.target.value) || 1)) })} />
            </label>
            <label className="text-sm">
              <span className="font-medium">Max steps</span>
              <input type="number" className={cx(inputCls, 'mt-2')} placeholder="no limit" value={j.assertions.maxTurns ?? ''} onChange={(e) => set({ maxTurns: e.target.value ? Number(e.target.value) : undefined })} />
            </label>
          </section>
          <p className="text-xs text-faint">Every run gets a fresh copy of your server, so tests never see each other’s data. All your skills are installed.</p>
        </div>
        <div className="flex items-center gap-2 border-t border-line px-7 py-4">
          {onDelete && <Button variant="danger" onClick={onDelete}>Delete</Button>}
          <Button variant="ghost" className="ml-auto" onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={() => onSave(j)}>Save test</Button>
        </div>
      </aside>
    </>
  )
}

/**
 * What to paste into the coding agent in this project when tests fail. It names what
 * failed and points at the CLI for the rest, so the agent reads the current results
 * itself (for free, with --last) rather than a copy of this page.
 */
export function agentPrompt(failing: Test[], total: number, server: string, project: string, cmd: string) {
  const line = (t: Test) => {
    const trials = t.last?.trials ?? []
    const passed = trials.filter((r) => r.pass).length
    const counts = new Map<string, number>()
    for (const r of trials) for (const c of r.checks.filter((c) => !c.pass)) counts.set(`${c.name}: ${c.detail}`, (counts.get(`${c.name}: ${c.detail}`) ?? 0) + 1)
    const top = t.last?.error ?? [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
    return `- ${t.name} (passed ${passed}/${trials.length})${top ? `: ${top.length > 160 ? `${top.slice(0, 159)}…` : top}` : ''}`
  }
  return [
    `${failing.length} of ${total} MCP Dev Studio tests for the ${server} MCP server are failing${project ? `, in ${project}` : ''}:`,
    '',
    ...failing.map(line),
    '',
    'See what the agent did in each failing run (no agents run, nothing spent):',
    `  ${cmd} --last --failed --json`,
    "Each failing test lists the checks that failed, the agent's calls with their results, what it said, and its transcript.",
    '',
    'Fix what those runs point to: a tool description, a skill, or what the server returns or does. If a test expects the wrong thing, tell me rather than bending the server to fit it.',
    '',
    'Then rerun just those tests:',
    `  ${cmd} --failed --json`,
    '',
    'Tell me what you changed and how the pass rates moved.',
  ].join('\n')
}

function AgentPrompt({ prompt }: { prompt: string }) {
  const { toast } = useApp()
  const [open, setOpen] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(prompt)
      toast('Copied. Paste it into Claude Code or Codex in this project.')
      setOpen(false)
    } catch {
      toast("Couldn't copy: select the text and copy it yourself", 'bad')
    }
  }
  return (
    <>
      <Button variant="ghost" onClick={() => setOpen(true)}>
        Prompt for your agent
      </Button>
      <Modal open={open} onClose={() => setOpen(false)} title="Ask your coding agent to fix these" width="max-w-2xl">
        <div className="space-y-4 p-5 text-sm">
          <p className="text-muted">Paste this into Claude Code or Codex in this project. It reads the results with the studio’s CLI, then reruns only what failed.</p>
          <Code className="max-h-96 select-all">{prompt}</Code>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Close
            </Button>
            <Button variant="primary" onClick={() => void copy()}>
              Copy prompt
            </Button>
          </div>
        </div>
      </Modal>
    </>
  )
}

/** A run started outside the UI (Claude in a terminal, or CI), followed live from .mcp-dev-studio/live/. */
function OutsideRun({ run }: { run: LiveRun }) {
  const done = run.tests.reduce((a, t) => a + t.trials.length, 0)
  const total = run.tests.reduce((a, t) => a + t.total, 0)
  const passed = run.tests.filter((t) => t.pass).length
  return (
    <section className="mt-8 rounded-xl border border-line px-4 py-3">
      <div className="flex items-center gap-2 text-sm">
        {run.done ? <span className={cx('size-2 rounded-full', passed === run.tests.length ? 'bg-good' : 'bg-bad')} /> : <Spinner />}
        <span className="font-medium">{run.done ? `${passed}/${run.tests.length} tests passed` : `Running: ${done}/${total} runs`}</span>
        <span className="text-faint">
          {run.source === 'ci' ? 'in CI' : 'from the terminal'} · {run.host} · {fmt.ago(run.startedAt)}
        </span>
      </div>
      <div className="mt-2 space-y-1">
        {run.tests.map((t) => (
          <div key={t.slug} className="flex items-center gap-3 text-sm">
            <span className={cx('min-w-0 flex-1 truncate', t.state === 'waiting' ? 'text-faint' : 'text-muted')}>{t.name}</span>
            <span className="flex gap-1">
              {Array.from({ length: t.total }, (_, i) => (
                <span key={i} className={cx('size-2 rounded-full', t.trials[i] === undefined ? (t.state === 'running' && i === t.trials.length ? 'bg-warn pulse' : 'bg-line-strong') : t.trials[i] ? 'bg-good' : 'bg-bad')} />
              ))}
            </span>
          </div>
        ))}
      </div>
    </section>
  )
}

interface ShareInfo {
  shared: boolean
  dir: string
  files: string[]
  inRepo: boolean
  ignored: boolean
  uncommitted: boolean
}

/**
 * Sharing puts files in the user's repo, so it's a deliberate step: a dialog that says
 * exactly what moves, what stays private, and what to commit. Undoing it is just as explicit.
 */
function Share({ shared, count, onChange }: { shared: boolean; count: number; onChange: (shared: boolean) => Promise<void> }) {
  const [open, setOpen] = useState(false)
  const [info, setInfo] = useState<ShareInfo>()
  const [busy, setBusy] = useState(false)
  const [unshare, setUnshare] = useState(false)
  const load = () => void api.get<ShareInfo>('/api/tests/share').then(setInfo)
  useEffect(load, [shared])
  // Committing happens in the terminal, which changes no file the studio watches: re-check on return.
  useEffect(() => {
    window.addEventListener('focus', load)
    return () => window.removeEventListener('focus', load)
  }, [])
  const close = () => {
    setOpen(false)
    setUnshare(false)
  }
  const act = async (on: boolean) => {
    setBusy(true)
    try {
      await onChange(on)
      close()
    } finally {
      setBusy(false)
    }
  }
  const dir = info?.dir ?? '.mcp-dev-studio/tests'
  const commit = `git add ${dir.split('/')[0]} && git commit -m "Add MCP Dev Studio tests"`
  const tests = `${count} test${count === 1 ? '' : 's'}`

  return (
    <>
      {shared ? (
        <button onClick={() => (load(), setOpen(true))} className="flex items-center gap-2 rounded-md px-3 text-sm text-muted hover:bg-hover hover:text-fg">
          <span className={cx('size-2 rounded-full', info?.uncommitted ? 'bg-warn' : 'bg-good')} />
          {info?.uncommitted ? 'Shared, not committed' : 'Shared in repo'}
        </button>
      ) : (
        <Button variant="ghost" onClick={() => (load(), setOpen(true))}>
          Share with team…
        </Button>
      )}
      <Modal open={open} onClose={close} title={shared ? 'Tests are shared in this repo' : 'Share tests with your team'} width="max-w-xl">
        <div className="space-y-4 p-5 text-sm">
          {!shared ? (
            <>
              <p className="text-muted">
                Your {tests} are only on your machine. Sharing moves them into this repo, so anyone who clones it can run them.
              </p>
              <div>
                <div className="mb-1.5 font-medium">Goes into the repo</div>
                <Code className="max-h-40">{[`${dir}/`, ...(info?.files ?? []).map((f) => `  ${f}`), `${dir.split('/')[0]}/README.md`].join('\n')}</Code>
              </div>
              <div>
                <div className="mb-1.5 font-medium">Stays on your machine</div>
                <p className="text-muted">Results, transcripts, history, settings and server credentials. Each teammate keeps their own.</p>
              </div>
              {info && !info.inRepo && <p className="text-warn">This folder isn’t a git repo, so there’s nothing to share the tests through.</p>}
              {info?.ignored && <p className="text-warn">Your .gitignore ignores {dir}, so git won’t pick these files up. Remove that rule first.</p>}
              <p className="text-muted">Nothing is committed for you. Commit when you’re ready:</p>
              <Code>{commit}</Code>
              <div className="flex justify-end gap-2 pt-1">
                <Button variant="ghost" onClick={close}>
                  Cancel
                </Button>
                <Button variant="primary" disabled={busy || !info?.inRepo || !count} onClick={() => void act(true)}>
                  {busy ? <Spinner /> : null} Move {tests} into the repo
                </Button>
              </div>
            </>
          ) : !unshare ? (
            <>
              <p className="text-muted">
                Your {tests} live in <span className="mono text-fg">{dir}</span>. Anyone who clones the repo gets them; results stay on each machine.
              </p>
              {info?.uncommitted ? (
                <>
                  <p className="text-warn">Not committed yet, so your team doesn’t have them.</p>
                  <Code>{commit}</Code>
                </>
              ) : (
                <p className="text-good">Committed.</p>
              )}
              <div className="flex items-center justify-between gap-2 pt-1">
                <Button variant="ghost" onClick={() => setUnshare(true)}>
                  Move back to my machine…
                </Button>
                <Button variant="primary" onClick={close}>
                  Done
                </Button>
              </div>
            </>
          ) : (
            <>
              <p className="text-muted">
                This moves your {tests} out of <span className="mono text-fg">{dir}</span> and back to your machine only.
              </p>
              <p className="text-warn">Once you commit that, teammates lose these tests.</p>
              <div className="flex justify-end gap-2 pt-1">
                <Button variant="ghost" onClick={() => setUnshare(false)}>
                  Back
                </Button>
                <Button variant="primary" disabled={busy} onClick={() => void act(false)}>
                  {busy ? <Spinner /> : null} Move back to my machine
                </Button>
              </div>
            </>
          )}
        </div>
      </Modal>
    </>
  )
}
