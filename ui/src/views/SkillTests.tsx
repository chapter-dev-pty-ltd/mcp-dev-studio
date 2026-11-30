// Trigger tests that live next to a skill: prompts that should load it and
// near-misses that shouldn't, run N times in real Claude Code against the
// current (even unsaved) draft, with every other skill installed as competition.
import { useEffect, useState } from 'react'
import { useApp } from '../lib/state'
import { api, fmt, stream, type Journey, type JourneyResult, type RunEvent, type TrialResult } from '../lib/api'
import { Spinner, cx, inputCls } from '../components/ui'
import { AgentTurn, groupEvents } from './Trace'

type Test = Journey & { last?: JourneyResult & { at: string; draft?: boolean } }
interface Live {
  events: RunEvent[][]
  trials: (TrialResult | undefined)[]
  result?: JourneyResult
}

export function SkillTests({ skillId, skillName, content, dirty }: { skillId: string; skillName: string; content: string; dirty: boolean }) {
  const { state, toast } = useApp()
  const server = state?.surface?.server.name ?? 'your server'
  const trials = state?.settings.trials ?? 3
  const [tests, setTests] = useState<Test[]>([])
  const [live, setLive] = useState<Record<string, Live>>({})
  const [running, setRunning] = useState<string[]>([])
  const [open, setOpen] = useState<string>()
  const [suggesting, setSuggesting] = useState(false)

  const load = async () => setTests((await api.get<Test[]>('/api/journeys')).filter((j) => j.skill === skillName))
  useEffect(() => {
    void load()
    setLive({})
    setOpen(undefined)
  }, [skillName]) // eslint-disable-line react-hooks/exhaustive-deps

  const add = async (prompt: string, should: boolean) => {
    const p = prompt.trim()
    if (!p) return
    await api.post('/api/journeys', {
      name: `${should ? 'Loads' : 'Skips'} ${skillName}: ${p.slice(0, 50)}`,
      prompts: [p],
      skills: ['*'],
      skill: skillName,
      trials,
      assertions: should ? { usesServer: false, expectSkills: [skillName] } : { usesServer: false, forbidSkills: [skillName] },
    })
    await load()
  }
  const remove = async (slug: string) => {
    await api.del(`/api/journeys/${slug}`)
    await load()
  }
  const suggest = async () => {
    setSuggesting(true)
    try {
      const r = await api.post<{ should: string[]; shouldNot: string[] }>('/api/skills/suggest-tests', { content })
      for (const p of r.should) await add(p, true)
      for (const p of r.shouldNot) await add(p, false)
    } catch (e) {
      toast((e as Error).message, 'bad')
    } finally {
      setSuggesting(false)
    }
  }

  const run = async (t: Test) => {
    setRunning((r) => [...r, t.slug])
    setLive((l) => ({ ...l, [t.slug]: { events: [], trials: [] } }))
    try {
      await stream(`/api/journeys/${t.slug}/run`, { skillOverride: { id: skillId, content } }, (l: { trial?: number; event?: RunEvent; type?: string; result?: TrialResult & JourneyResult }) =>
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
    } catch (e) {
      toast((e as Error).message, 'bad')
    } finally {
      setRunning((r) => r.filter((x) => x !== t.slug))
    }
  }
  const runAll = async () => {
    for (const t of tests) await run(t)
  }

  const should = tests.filter((t) => t.assertions.expectSkills?.includes(skillName))
  const shouldNot = tests.filter((t) => t.assertions.forbidSkills?.includes(skillName))
  const spent = Object.values(live).reduce((a, l) => a + (l.result?.costUsd ?? 0), 0)

  const row = (t: Test) => {
    const l = live[t.slug]
    const isRunning = running.includes(t.slug)
    const positive = !!t.assertions.expectSkills?.includes(skillName)
    const n = t.trials ?? trials
    const results = l ? l.trials : (t.last?.trials ?? [])
    const fresh = !!l?.result || (!!t.last && !l)
    const loaded = results.filter((r) => r?.summary.host?.skillsLoaded.includes(skillName)).length
    const done = results.filter(Boolean).length
    const good = positive ? loaded : done - loaded
    const isOpen = open === t.slug
    return (
      <div key={t.slug} className="group">
        <div className="flex items-start gap-2.5 py-2.5">
          <div className="mt-1 flex w-12 shrink-0 gap-0.5">
            {Array.from({ length: n }, (_, i) => {
              const r = results[i]
              const hit = r?.summary.host?.skillsLoaded.includes(skillName)
              const ok = r ? (positive ? hit : !hit) : undefined
              return <span key={i} className={cx('size-2.5 rounded-full', ok === undefined ? (isRunning ? 'bg-line-strong pulse' : 'bg-line') : ok ? 'bg-good' : 'bg-bad', !fresh && r && 'opacity-60')} title={r ? (hit ? 'loaded the skill' : 'did not load it') : undefined} />
            })}
          </div>
          <button onClick={() => setOpen(isOpen ? undefined : t.slug)} className="min-w-0 flex-1 text-left text-sm leading-snug text-fg">
            “{t.prompts[0]}”
            {done > 0 && (
              <span className={cx('mt-0.5 block text-xs', good === done ? 'text-good' : good === 0 ? 'text-bad' : 'text-warn')}>
                {positive ? `loaded ${loaded}/${done}` : `stayed out ${done - loaded}/${done}`}
                <span className="text-faint">
                  {' '}· used {server} {results.filter((r) => r?.summary.host?.usedServer).length}/{done}
                  {!l && t.last && ` · ${fmt.ago(t.last.at)}${t.last.draft ? ' (draft)' : ''}`}
                </span>
              </span>
            )}
          </button>
          <div className="flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
            <button onClick={() => void remove(t.slug)} className="px-1 text-xs text-faint hover:text-bad">remove</button>
            <button onClick={() => void run(t)} disabled={isRunning} className="px-1 text-xs text-muted hover:text-fg">{isRunning ? <Spinner /> : 'run'}</button>
          </div>
        </div>
        {isOpen && <Transcripts live={l} server={server} />}
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-line px-5">
        <span className="text-sm font-medium">Does Claude pick it up?</span>
        <button onClick={() => void runAll()} disabled={!tests.length || running.length > 0} className="ml-auto flex h-7 items-center gap-1.5 rounded-lg bg-accent px-2.5 text-xs font-medium text-white disabled:opacity-40">
          {running.length ? <Spinner /> : '▶'} Run all
        </button>
      </div>
      <div className="flex-1 overflow-auto px-5 pb-8">
        <p className="pt-4 text-xs leading-relaxed text-faint">
          Each prompt runs {trials}× in real Claude Code with all your skills installed{dirty ? <>, using <span className="text-accent">your unsaved draft</span></> : ''}. Claude only sees the name and description when choosing.
        </p>

        <h4 className="mt-6 text-xs font-medium text-muted">Should load it</h4>
        <div className="divide-y divide-line">{should.map(row)}</div>
        <AddPrompt placeholder="A request that should load this skill…" onAdd={(p) => void add(p, true)} />

        <h4 className="mt-8 text-xs font-medium text-muted">Shouldn’t load it</h4>
        <div className="divide-y divide-line">{shouldNot.map(row)}</div>
        <AddPrompt placeholder="A near-miss that shouldn’t…" onAdd={(p) => void add(p, false)} />

        {!tests.length && (
          <button onClick={() => void suggest()} disabled={suggesting} className="mt-8 flex w-full items-center justify-center gap-2 rounded-xl border border-dashed border-line-strong py-3 text-sm text-muted hover:text-fg">
            {suggesting ? <><Spinner /> Writing prompts…</> : '✦ Suggest prompts from this skill'}
          </button>
        )}
        {spent > 0 && <div className="mt-6 text-xs text-faint">This session’s runs cost {fmt.usd(spent)}.</div>}
      </div>
    </div>
  )
}

function AddPrompt({ placeholder, onAdd }: { placeholder: string; onAdd: (p: string) => void }) {
  const [v, setV] = useState('')
  return (
    <input
      value={v}
      onChange={(e) => setV(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && v.trim()) onAdd(v), setV('')
      }}
      placeholder={placeholder}
      className={cx(inputCls, 'mt-2 border-dashed bg-transparent text-sm')}
    />
  )
}

function Transcripts({ live, server }: { live?: Live; server: string }) {
  const [i, setI] = useState(0)
  if (!live?.events.length) return <div className="mb-3 ml-[58px] text-xs text-faint">Run it to see what Claude did.</div>
  const { turns } = groupEvents(live.events[i] ?? [])
  return (
    <div className="mb-4 ml-[58px] rounded-xl border border-line p-3">
      <div className="mb-2 flex gap-1 text-xs">
        {live.events.map((_, k) => (
          <button key={k} onClick={() => setI(k)} className={cx('h-6 w-7 rounded-md', i === k ? 'bg-hover text-fg' : 'text-faint hover:text-muted')}>{k + 1}</button>
        ))}
      </div>
      {turns.map((t, k) => <AgentTurn key={k} turn={t} compact server={server} skills={[]} running={!live.trials[i]} />)}
    </div>
  )
}
