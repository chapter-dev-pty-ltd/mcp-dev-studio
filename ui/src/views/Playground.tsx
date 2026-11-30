// Talk to your server through a real agent: by default, real Claude Code with
// your server connected and your skills installed. Every answer says whether it
// actually used your server and which skill (if any) it picked.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useApp } from '../lib/state'
import { api, fmt, stream, type HostInfo, type Journey, type JudgeVerdict, type Overrides, type RunEvent, type RunSummary, type SkillWithLint } from '../lib/api'
import { Button, Empty, Spinner, cx, inputCls } from '../components/ui'
import { AgentTurn, TurnMeta, groupEvents, type SkillInfo } from './Trace'
import { Editor, blank } from './Tests'

export function useHosts() {
  const [hosts, setHosts] = useState<HostInfo[]>([])
  const load = () => void api.get<HostInfo[]>('/api/hosts').then(setHosts)
  useEffect(load, [])
  return Object.assign(hosts, { reload: load })
}

/** First prompts for this server: phrased from its tools at once, then written by a model (cached). */
function useStarters(surfaceVersion: number) {
  const [prompts, setPrompts] = useState<string[]>([])
  useEffect(() => {
    let stop = false
    let tries = 0
    const load = () =>
      api.get<{ prompts: string[]; pending?: boolean }>('/api/starters').then(
        (r) => {
          if (stop) return
          setPrompts(r.prompts)
          if (r.pending && tries++ < 12) setTimeout(load, 2500)
        },
        () => {},
      )
    void load()
    return () => void (stop = true)
  }, [surfaceVersion])
  return prompts
}

/** One agent answering in the Playground: Claude Code or Codex, on a model ('' = its default). */
type Lane = { key: string; host: HostInfo['id']; model: string }
type LaneState = { session?: string; events: RunEvent[] }

interface ModelOption {
  id: string
  name: string
  note?: string
  latest?: boolean
}
type Models = Partial<Record<HostInfo['id'], ModelOption[]>>

/** The models each agent offers (Codex's list comes from your own account). */
let modelsCache: Models = {}
function useModels() {
  const [models, setModels] = useState<Models>(modelsCache)
  useEffect(() => void api.get<Models>('/api/models').then((m) => ((modelsCache = m), setModels(m)), () => {}), [])
  return models
}

/** "Claude Code · Haiku 5.5"; or just "Haiku 5.5" when every lane is the same agent. */
const laneName = (l: Lane, hosts: HostInfo[], all?: Lane[]) => {
  const host = hosts.find((h) => h.id === l.host)?.label ?? l.host
  const model = l.model ? (modelsCache[l.host]?.find((m) => m.id === l.model)?.name ?? l.model) : 'Default'
  if (all && all.length > 1 && all.every((x) => x.host === l.host)) return model
  return l.model ? `${host} · ${model}` : host
}

export function Playground() {
  const { state, handoff, setHandoff, toast, go, setSettingsOpen, surfaceVersion } = useApp()
  const hosts = useHosts()
  const starters = useStarters(surfaceVersion)
  const [skills, setSkills] = useState<SkillWithLint[]>([])
  const [enabled, setEnabled] = useState<string[] | null>(null)
  const [chosen, setChosen] = useState<Lane[] | null>(null)
  const [conv, setConv] = useState<Record<string, LaneState>>({})
  const [input, setInput] = useState('')
  const [running, setRunning] = useState(false)
  const [compare, setCompare] = useState(false)
  /** Groups the agents answering this chat, so History reopens them together. */
  const [chatId, setChatId] = useState(() => crypto.randomUUID())
  /** A past chat opened from History: read-only, since its agents have gone. */
  const [past, setPast] = useState<{ at: string } | null>(null)
  const [chatsOpen, setChatsOpen] = useState(false)
  const [draft, setDraft] = useState<Journey | null>(null)
  const bottom = useRef<HTMLDivElement>(null)
  const server = state?.surface?.server.name ?? 'your server'

  useEffect(() => {
    void api.get<{ skills: SkillWithLint[] }>('/api/skills').then((r) => {
      setSkills(r.skills)
      setEnabled((e) => e ?? r.skills.map((s) => s.id))
    })
  }, [])
  useEffect(() => {
    if (handoff?.prompt) setInput(handoff.prompt), setHandoff(null)
  }, [handoff, setHandoff])
  // The saved host, unless it isn't available and another agent is (e.g. Codex but no Claude Code).
  const saved = state?.settings.host ?? 'claude-code'
  const fallback = hosts.find((h) => h.id === saved)?.available === false ? hosts.find((h) => h.id !== 'api' && h.available)?.id : undefined
  const lanes: Lane[] = chosen ?? [{ key: 'a', host: fallback ?? saved, model: '' }]
  const primary = lanes[0]!
  const hostInfo = hosts.find((h) => h.id === primary.host)
  const agentHost = primary.host !== 'api'
  const multi = lanes.length > 1

  const byLane = useMemo(() => Object.fromEntries(lanes.map((l) => [l.key, groupEvents(conv[l.key]?.events ?? [])])), [conv, lanes])
  const { turns, init } = byLane[primary.key]!
  const prompts = turns.map((t) => t.prompt)
  const last = turns.at(-1)?.summary
  const installed: SkillInfo[] = (enabled ?? []).flatMap((id) => {
    const s = skills.find((x) => x.id === id)
    return s ? [{ name: s.name, description: s.description }] : []
  })

  const reset = useCallback(() => {
    for (const c of Object.values(conv)) if (c.session) void api.post(`/api/sessions/${c.session}/close`)
    setConv({})
    setRunning(false)
    setPast(null)
    setChatId(crypto.randomUUID())
  }, [conv])

  /** Reopen a past chat to read it. Its agents are gone, so it can't be continued. */
  const openChat = async (c: ChatRow) => {
    reset()
    const runs = await Promise.all(c.lanes.map((l) => api.get<{ events: RunEvent[] } | null>(`/api/runs/${l.runId}`)))
    const next: Lane[] = c.lanes.map((l, i) => ({ key: `past-${i}`, host: l.host as HostInfo['id'], model: l.model }))
    setChosen(next)
    setConv(Object.fromEntries(next.map((l, i) => [l.key, { events: runs[i]?.events ?? [] }])))
    setPast({ at: c.at })
    setChatsOpen(false)
  }
  const changeSetup = (fn: () => void) => {
    fn()
    if (Object.keys(conv).length) reset()
  }

  const send = async (text = input) => {
    const prompt = text.trim()
    if (!prompt || running) return
    setInput('')
    setRunning(true)
    const push = (key: string, patch: (c: LaneState) => LaneState) => setConv((all) => ({ ...all, [key]: patch(all[key] ?? { events: [] }) }))
    // Every agent gets the same message at the same time; each keeps its own conversation.
    const results = await Promise.allSettled(
      lanes.map(async (l) => {
        let id = conv[l.key]?.session
        if (!id) {
          id = (await api.post<{ id: string }>('/api/sessions', { host: l.host, model: l.model, skills: enabled ?? [], chat: chatId })).id
          const sid = id
          push(l.key, (c) => ({ ...c, session: sid }))
        }
        await stream(`/api/sessions/${id}/send`, { prompt }, (e: RunEvent) => {
          push(l.key, (c) => ({ ...c, events: [...c.events, e] }))
          requestAnimationFrame(() => bottom.current?.scrollIntoView({ block: 'end' }))
        })
      }),
    )
    const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
    if (failed) toast((failed.reason as Error).message, 'bad')
    if (results.every((r) => r.status === 'rejected')) setInput(prompt)
    setRunning(false)
  }

  const saveAsTest = () => {
    if (!last) return
    const evs = conv[primary.key]?.events ?? []
    const tools = [...new Set(evs.flatMap((e) => (e.type === 'tool_start' && e.kind === 'server' ? [e.name] : [])))]
    // Same draft the Tests page builds, opened here so the chat stays put.
    setDraft({ ...blank(state?.settings.trials ?? 3), name: prompts[0]!.slice(0, 70), prompts, skills: (enabled ?? []).length ? enabled! : ['*'], assertions: { expectTools: tools, maxTurns: last.modelCalls + 4, judge: 'The request was fully completed, as shown by the tool results.' } })
  }
  const saveDraft = async (j: Journey) => {
    if (!j.name.trim()) return toast('Give it a name', 'bad')
    await api.post('/api/journeys', { ...j, prompts: j.prompts.filter((p) => p.trim()) })
    setDraft(null)
    toast('Saved as a test')
  }

  if (hosts.length && !hostInfo?.available)
    return (
      <Empty
        title={agentHost ? 'Agents run in Claude Code or Codex' : 'Bare model needs an API key'}
        action={hostInfo?.fix ? <Button variant="primary" onClick={hosts.reload}>Check again</Button> : <Button variant="primary" onClick={() => setSettingsOpen(true)}>Settings</Button>}
      >
        {hostInfo?.detail}
        {hostInfo?.fix && <><br />Run this in a terminal, then check again:<pre className="mono mt-3 rounded-lg bg-raised px-3 py-2 text-left text-xs text-fg">{hostInfo.fix}</pre></>}
      </Empty>
    )

  const composer = past ? (
    <div className="flex items-center gap-3 rounded-2xl border border-line px-4 py-3 text-sm">
      <span className="text-muted">A past chat from {fmt.ago(past.at)}. Its agents have finished, so it can’t be continued.</span>
      <Button variant="primary" className="ml-auto" onClick={reset}>New chat</Button>
    </div>
  ) : (
    <div className="rounded-2xl border border-line-strong bg-panel px-4 pt-3 pb-2.5 focus-within:border-accent/70">
      <textarea
        autoFocus
        value={input}
        onChange={(e) => setInput(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) e.preventDefault(), void send()
        }}
        rows={turns.length ? 1 : 2}
        placeholder={turns.length ? 'Reply…' : 'Ask for something the way a user would…'}
        className="block max-h-48 w-full resize-none bg-transparent text-[15px] leading-relaxed outline-none placeholder:text-faint focus-visible:outline-none"
      />
      <div className="mt-2 flex items-center gap-1">
        <LanePicker hosts={hosts} lanes={lanes} onChange={(next) => changeSetup(() => setChosen(next))} />
        {agentHost && <SkillPicker skills={skills} enabled={enabled ?? []} toggle={(id) => changeSetup(() => setEnabled((e) => ((e ?? []).includes(id) ? (e ?? []).filter((x) => x !== id) : [...(e ?? []), id])))} />}
        {running ? (
          <button onClick={reset} className="ml-auto flex h-8 items-center gap-2 rounded-full bg-raised px-3 text-xs text-muted hover:text-fg">
            <span className="size-2 rounded-sm bg-fg" /> Stop
          </button>
        ) : (
          <button onClick={() => void send()} disabled={!input.trim()} className="ml-auto flex size-8 items-center justify-center rounded-full bg-fg text-bg transition-opacity disabled:opacity-25">
            ↑
          </button>
        )}
      </div>
    </div>
  )

  const actions = (
    <>
      <button onClick={saveAsTest} className="text-muted hover:text-fg">Save as test</button>
      {!multi && !past && <button onClick={() => setCompare(true)} className="text-muted hover:text-fg">Compare a change</button>}
      <button onClick={reset} className="text-muted hover:text-fg">New chat</button>
    </>
  )
  const rounds = Math.max(...lanes.map((l) => byLane[l.key]!.turns.length))

  return (
    <div className="relative flex h-full flex-col">
      <button onClick={() => setChatsOpen(true)} className="absolute top-3 left-4 z-10 flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-sm text-faint hover:bg-hover hover:text-fg">
        Chats
      </button>
      {chatsOpen && <Chats onOpen={(c) => void openChat(c)} onClose={() => setChatsOpen(false)} />}
      {draft && (
        <Editor test={draft} tools={state?.surface?.tools.map((t) => t.name) ?? []} skills={skills} server={server} onSave={(j) => void saveDraft(j)} onClose={() => setDraft(null)} />
      )}
      {!rounds ? (
        <div className="flex flex-1 flex-col items-center justify-center px-6 pb-24">
          <h1 className="text-[26px] font-semibold tracking-tight">What should the agent try?</h1>
          <p className="mt-2 max-w-lg text-center text-sm text-muted">
            {multi
              ? `${lanes.map((l) => laneName(l, hosts)).join(' and ')} answer side by side, each with ${server} connected${(enabled ?? []).length ? ` and ${(enabled ?? []).length} of your skills installed` : ''}.`
              : agentHost
                ? `Runs in real ${hostInfo?.label ?? 'Claude Code'} with ${server} connected${(enabled ?? []).length ? ` and ${(enabled ?? []).length} of your skills installed` : ''}. It decides on its own whether to use them.`
                : `A bare model with only ${server}'s tools. Good for isolating tool design, not realistic.`}
          </p>
          <div className="mt-8 w-full max-w-2xl">{composer}</div>
          <div className="mt-4 flex max-w-2xl flex-wrap justify-center gap-2">
            {starters.map((p) => (
              <button key={p} onClick={() => void send(p)} className="rounded-full border border-line px-3.5 py-1.5 text-sm text-muted hover:border-line-strong hover:text-fg">
                {p}
              </button>
            ))}
          </div>
        </div>
      ) : !multi ? (
        <>
          <div className="flex-1 overflow-auto">
            <div className="mx-auto max-w-2xl space-y-8 px-6 pt-8 pb-10">
              {init && (
                <div className="text-center text-xs text-faint">
                  {init.host} · {init.model} · {server}{' '}
                  <span className={init.serverStatus === 'connected' ? 'text-good' : 'text-bad'}>{init.serverStatus}</span> · {init.skillsInstalled.length} of your skills installed among {init.skillsAvailable} · {init.toolCount} tools
                </div>
              )}
              {turns.map((t, i) => (
                <div key={i} className="space-y-4">
                  <Bubble text={t.prompt} />
                  <AgentTurn turn={t} running={running && i === turns.length - 1} server={server} skills={agentHost ? installed : undefined} />
                  {t.summary && <TurnMeta s={t.summary}>{i === turns.length - 1 && !running && actions}</TurnMeta>}
                </div>
              ))}
              <div ref={bottom} />
            </div>
          </div>
          <div className="mx-auto w-full max-w-2xl px-6 pb-6">{composer}</div>
        </>
      ) : (
        <>
          <div className="flex-1 overflow-auto">
            <div className="mx-auto max-w-6xl space-y-8 px-6 pt-8 pb-10">
              {Array.from({ length: rounds }, (_, i) => (
                <div key={i} className="space-y-4">
                  {/* The message goes to every agent, so it sits centred above their answers. */}
                  <div className="flex justify-center">
                    <div className="max-w-2xl rounded-3xl bg-raised px-4 py-2.5 text-[15px] whitespace-pre-wrap">{prompts[i] ?? byLane[lanes.find((l) => byLane[l.key]!.turns[i])!.key]!.turns[i]!.prompt}</div>
                  </div>
                  <div className="grid items-start gap-4" style={{ gridTemplateColumns: `repeat(${lanes.length}, minmax(0, 1fr))` }}>
                    {lanes.map((l) => {
                      const t = byLane[l.key]!.turns[i]
                      const li = byLane[l.key]!.init
                      return (
                        <div key={l.key} className="min-w-0 rounded-2xl border border-line bg-panel px-5 pt-4 pb-3">
                          <div className="mb-3 flex items-baseline gap-2">
                            <span className="text-sm font-medium">{laneName(l, hosts, lanes)}</span>
                            {li && li.serverStatus !== 'connected' && <span className="text-xs text-bad">{server} {li.serverStatus}</span>}
                          </div>
                          {t ? <AgentTurn turn={t} compact running={running && i === rounds - 1} server={server} skills={l.host !== 'api' ? installed : undefined} /> : running ? <div className="text-sm text-faint"><Spinner /></div> : null}
                          {t?.summary && <div className="mt-3"><TurnMeta s={t.summary} /></div>}
                        </div>
                      )
                    })}
                  </div>
                </div>
              ))}
              {!running && <div className="flex justify-center gap-4 text-xs">{actions}</div>}
              <div ref={bottom} />
            </div>
          </div>
          <div className="mx-auto w-full max-w-2xl px-6 pb-6">{composer}</div>
        </>
      )}
      {compare && <Compare prompts={prompts} skills={skills} enabled={enabled ?? []} host={primary.host} onClose={() => setCompare(false)} />}
    </div>
  )
}

/** Latest models first, each with what it's for; older ones below, quieter. */
function ModelList({ options, value, onPick }: { options: ModelOption[]; value: string; onPick: (id: string) => void }) {
  const groups: [string, ModelOption[]][] = [
    ['', options.filter((m) => !m.id)],
    ['Latest', options.filter((m) => m.id && m.latest)],
    ['Older', options.filter((m) => m.id && !m.latest)],
  ]
  return (
    <div className="mx-2 mb-2 max-h-72 overflow-auto rounded-lg bg-raised p-1">
      {groups.map(([title, list]) =>
        list.length ? (
          <div key={title || 'default'}>
            {title && <div className="px-2.5 pt-2 pb-1 text-[11px] font-medium text-faint">{title}</div>}
            {list.map((m) => (
              <button key={m.id || 'default'} onClick={() => onPick(m.id)} className={cx('flex w-full items-baseline gap-2 rounded-md px-2.5 py-1.5 text-left hover:bg-hover', m.id === value && 'bg-hover')}>
                <span className={cx('shrink-0 text-sm', title === 'Older' ? 'text-muted' : 'text-fg')}>{m.name}</span>
                {m.note && <span className="truncate text-xs text-faint">{m.note}</span>}
                {m.id === value && <span className="ml-auto text-xs text-accent">✓</span>}
              </button>
            ))}
          </div>
        ) : null,
      )}
    </div>
  )
}

interface ChatRow {
  chat: string
  at: string
  prompt: string
  turns: number
  lanes: { runId: string; host: string; model: string }[]
}

/** Past chats, newest first. */
function Chats({ onOpen, onClose }: { onOpen: (c: ChatRow) => void; onClose: () => void }) {
  const hosts = useHosts()
  const [rows, setRows] = useState<ChatRow[]>()
  useEffect(() => void api.get<ChatRow[]>('/api/chats').then(setRows, () => setRows([])), [])
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', k)
    return () => window.removeEventListener('keydown', k)
  }, [onClose])
  return (
    <>
      <div className="fixed inset-0 z-30 bg-black/20" onClick={onClose} />
      <aside className="enter fixed inset-y-0 left-0 z-40 flex w-[380px] max-w-full flex-col border-r border-line-strong bg-bg" style={{ boxShadow: 'var(--shadow)' }}>
        <div className="flex items-center px-5 pt-5 pb-3">
          <h2 className="font-medium">Chats</h2>
          <button onClick={onClose} className="ml-auto flex size-8 items-center justify-center rounded-lg text-xl text-muted hover:bg-hover hover:text-fg">×</button>
        </div>
        <div className="flex-1 overflow-auto px-2 pb-6">
          {!rows ? (
            <div className="px-3 py-4 text-sm text-faint">Loading…</div>
          ) : !rows.length ? (
            <div className="px-3 py-4 text-sm text-faint">No chats yet. They’re kept here as you have them.</div>
          ) : (
            rows.map((c) => (
              <button key={c.chat} onClick={() => onOpen(c)} className="block w-full rounded-lg px-3 py-2.5 text-left hover:bg-hover">
                <span className="block truncate text-sm">{c.prompt}</span>
                <span className="mt-0.5 block truncate text-xs text-faint">
                  {c.lanes.map((l) => laneName({ key: '', host: l.host as HostInfo['id'], model: l.model }, hosts)).join(' + ')} · {c.turns > 1 ? `${c.turns} messages · ` : ''}
                  {fmt.ago(c.at)}
                </span>
              </button>
            ))
          )}
        </div>
      </aside>
    </>
  )
}

function Bubble({ text }: { text: string }) {
  return (
    <div className="flex justify-end">
      <div className="max-w-[85%] rounded-3xl bg-raised px-4 py-2.5 text-[15px] whitespace-pre-wrap">{text}</div>
    </div>
  )
}

function Menu({ label, children, className }: { label: React.ReactNode; children: (close: () => void) => React.ReactNode; className?: string }) {
  const [open, setOpen] = useState(false)
  // Open toward whichever side of the button has more room, and never past the window's edge.
  const [place, setPlace] = useState<{ up: boolean; max: number }>({ up: true, max: 400 })
  const btn = useRef<HTMLButtonElement>(null)
  const toggle = () => {
    const r = btn.current?.getBoundingClientRect()
    if (r) {
      const above = r.top - 16
      const below = window.innerHeight - r.bottom - 16
      setPlace({ up: above >= below, max: Math.max(200, Math.max(above, below) - 12) })
    }
    setOpen((v) => !v)
  }
  return (
    <div className="relative">
      <button ref={btn} onClick={toggle} className={cx('h-7 rounded-lg px-2 text-xs hover:bg-hover', className ?? 'text-faint hover:text-muted')}>
        {label}
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div className={cx('enter absolute left-0 z-20 w-[26rem] overflow-auto rounded-xl border border-line-strong bg-panel p-1.5', place.up ? 'bottom-9' : 'top-9')} style={{ boxShadow: 'var(--shadow)', maxHeight: place.max }}>
            {children(() => setOpen(false))}
          </div>
        </>
      )}
    </div>
  )
}

/**
 * Who answers: one agent by default, or a few side by side (another agent, or the
 * same agent on another model). The label stays one short line either way.
 */
function LanePicker({ hosts, lanes, onChange }: { hosts: HostInfo[]; lanes: Lane[]; onChange: (lanes: Lane[]) => void }) {
  const { state, setSettingsOpen } = useApp()
  const agents = hosts.filter((h) => h.available)
  const models = useModels()
  const [openModels, setOpenModels] = useState<string>()
  const single = lanes.length === 1 ? lanes[0]! : undefined
  const defaultModel = (l: Lane) => (l.host === 'claude-code' ? state?.settings.hostModel : l.host === 'codex' ? state?.settings.codexModel : state?.settings.model) || 'default model'
  const sameAgent = lanes.every((l) => l.host === lanes[0]!.host)
  const label = single ? (
    <>
      {hosts.find((h) => h.id === single.host)?.label ?? single.host} <span className="opacity-60">· {single.model ? (models[single.host]?.find((m) => m.id === single.model)?.name ?? single.model) : defaultModel(single)}</span>
    </>
  ) : sameAgent ? (
    <>
      {lanes.map((l) => laneName(l, hosts, lanes)).join(' + ')} <span className="opacity-60">· {hosts.find((h) => h.id === lanes[0]!.host)?.label}</span>
    </>
  ) : (
    lanes.map((l) => laneName(l, hosts)).join(' + ')
  )
  const update = (key: string, patch: Partial<Lane>) => onChange(lanes.map((l) => (l.key === key ? { ...l, ...patch } : l)))
  const add = () => {
    // Suggest what's most useful next: the other agent, else the same agent on a smaller model.
    const other = agents.find((h) => h.id !== 'api' && !lanes.some((l) => l.host === h.id))
    const next: Lane = other ? { key: crypto.randomUUID(), host: other.id, model: '' } : { key: crypto.randomUUID(), host: lanes[0]!.host, model: lanes[0]!.host === 'claude-code' ? 'claude-haiku-5-5' : '' }
    onChange([...lanes, next])
  }
  return (
    <Menu label={label} className="text-muted hover:text-fg">
      {(close) => (
        <>
          <div className="px-2.5 pt-1.5 pb-1 text-xs text-faint">{single ? 'Answers in' : 'Each answers the same message'}</div>
          {lanes.map((l) => (
            <div key={l.key} className="rounded-lg">
              <div className="flex items-center gap-1.5 px-2.5 py-1.5">
                <select value={l.host} onChange={(e) => (update(l.key, { host: e.target.value as HostInfo['id'], model: '' }), setOpenModels(l.key))} className="min-w-0 flex-1 rounded-md bg-transparent py-1 text-sm outline-none hover:bg-hover">
                  {hosts.map((h) => (
                    <option key={h.id} value={h.id} disabled={!h.available}>{h.label}</option>
                  ))}
                </select>
                {models[l.host] ? (
                  <button onClick={() => setOpenModels(openModels === l.key ? undefined : l.key)} className={cx('rounded-md px-2 py-1 text-sm hover:bg-hover', openModels === l.key ? 'bg-hover text-fg' : 'text-muted')}>
                    {l.model ? (models[l.host]!.find((m) => m.id === l.model)?.name ?? l.model) : 'Default'} ▾
                  </button>
                ) : (
                  <input value={l.model} onChange={(e) => update(l.key, { model: e.target.value })} placeholder="default model" className="w-28 rounded-md bg-transparent px-1 py-1 text-sm text-muted outline-none placeholder:text-faint hover:bg-hover" />
                )}
                {lanes.length > 1 && (
                  <button onClick={() => onChange(lanes.filter((x) => x.key !== l.key))} title="Remove" className="flex size-6 items-center justify-center rounded-md text-faint hover:bg-hover hover:text-fg">×</button>
                )}
              </div>
              {openModels === l.key && models[l.host] && <ModelList options={models[l.host]!} value={l.model} onPick={(id) => (update(l.key, { model: id }), setOpenModels(undefined))} />}
            </div>
          ))}
          {lanes.length < 3 && (
            <button onClick={add} className="w-full rounded-lg px-2.5 py-2 text-left text-sm text-muted hover:bg-hover hover:text-fg">
              + Compare with another agent or model
            </button>
          )}
          <button onClick={() => (close(), setSettingsOpen(true))} className="w-full rounded-lg px-2.5 py-2 text-left text-xs text-faint hover:bg-hover hover:text-muted">
            Setup and budget… <span className="opacity-60">{state?.settings.hostSetup === 'mine' ? '(using your own agent setup)' : '(clean agents)'}</span>
          </button>
        </>
      )}
    </Menu>
  )
}

function SkillPicker({ skills, enabled, toggle }: { skills: SkillWithLint[]; enabled: string[]; toggle: (id: string) => void }) {
  return (
    <Menu label={`${enabled.length} skill${enabled.length === 1 ? '' : 's'} installed`} className={enabled.length ? 'text-accent' : undefined}>
      {() => (
        <>
          <div className="px-2.5 pt-1.5 pb-1 text-xs text-faint">Installed in Claude Code. It decides from each skill’s name and description whether to load it.</div>
          {skills.map((s) => (
            <button key={s.id} onClick={() => toggle(s.id)} className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-hover">
              <span className={cx('mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border text-[10px]', enabled.includes(s.id) ? 'border-accent bg-accent text-white' : 'border-line-strong')}>{enabled.includes(s.id) && '✓'}</span>
              <span className="min-w-0">
                <span className="block text-sm">{s.name}</span>
                <span className={cx('block truncate text-xs', s.description ? 'text-faint' : 'text-bad')}>{s.description || 'No description, only the name to go on'}</span>
              </span>
            </button>
          ))}
          {!skills.length && <div className="px-2.5 py-2 text-sm text-faint">No skills yet.</div>}
        </>
      )}
    </Menu>
  )
}

interface SideResult {
  rates: { total: number; usedServer: number; passed: number }
  skillLoaded: number
  avg: RunSummary
  costUsd: number
  trials: { pass: boolean; summary: RunSummary; verdict?: JudgeVerdict; error?: string }[]
}
type Side = { events: RunEvent[][]; result?: SideResult }

/** Same conversation, one change, N real runs each side. */
function Compare({ prompts, skills, enabled, host, onClose }: { prompts: string[]; skills: SkillWithLint[]; enabled: string[]; host: HostInfo['id']; onClose: () => void }) {
  const { state, toast, refresh } = useApp()
  const tools = state?.surface?.tools ?? []
  const server = state?.surface?.server.name ?? 'server'
  const [base, setBase] = useState<Overrides>({})
  const [tool, setTool] = useState(tools[0]?.name ?? '')
  const [desc, setDesc] = useState<Record<string, string>>({})
  const [bSkills, setBSkills] = useState(enabled)
  const [skillText, setSkillText] = useState<Record<string, string>>({})
  const [editingSkill, setEditingSkill] = useState<string>()
  const [criteria, setCriteria] = useState('The request was fully completed, as shown by the tool results.')
  const [trials, setTrials] = useState(host !== 'api' ? 3 : 1)
  const [run, setRun] = useState<{ a: Side; b: Side } | null>(null)
  const [view, setView] = useState(0)
  const [running, setRunning] = useState(false)

  useEffect(() => void api.get<Overrides>('/api/overrides').then(setBase), [])
  const original = (n: string) => base[n]?.description ?? tools.find((t) => t.name === n)?.description ?? ''
  const bOverrides = useMemo(() => {
    const o: Overrides = structuredClone(base)
    for (const [n, d] of Object.entries(desc)) if (d !== original(n)) o[n] = { ...o[n], description: d }
    return o
  }, [base, desc]) // eslint-disable-line react-hooks/exhaustive-deps
  const changedTools = Object.keys(desc).filter((n) => desc[n] !== original(n))
  const changedSkills = Object.keys(skillText).filter((id) => skillText[id] !== skills.find((s) => s.id === id)?.content)
  const changes = changedTools.length + changedSkills.length + (bSkills.join() !== enabled.join() ? 1 : 0)

  const start = useCallback(async () => {
    setRunning(true)
    setView(0)
    setRun({ a: { events: [] }, b: { events: [] } })
    try {
      await stream(
        '/api/compare',
        {
          prompts,
          trials,
          judge: criteria.trim() || undefined,
          a: { host, skills: enabled, overrides: base },
          b: { host, skills: bSkills.filter((id) => skillText[id] === undefined), skillsInline: bSkills.filter((id) => skillText[id] !== undefined).map((id) => ({ name: skills.find((s) => s.id === id)?.name ?? id, content: skillText[id]! })), overrides: bOverrides },
        },
        (l: { variant?: 'a' | 'b'; trial?: number; event?: RunEvent; type?: string; a?: SideResult; b?: SideResult }) => {
          if (l.type === 'compare_end') setRun((r) => r && { a: { ...r.a, result: l.a }, b: { ...r.b, result: l.b } })
          else if (l.variant && l.event && l.trial !== undefined)
            setRun((r) => {
              if (!r) return r
              const side = r[l.variant!]
              const ev = [...side.events]
              ev[l.trial!] = [...(ev[l.trial!] ?? []), l.event!]
              return { ...r, [l.variant!]: { ...side, events: ev } }
            })
        },
      )
    } catch (e) {
      toast((e as Error).message, 'bad')
    } finally {
      setRunning(false)
    }
  }, [prompts, trials, criteria, host, enabled, base, bSkills, skillText, skills, bOverrides, toast])

  const apply = async () => {
    await api.put('/api/overrides', bOverrides)
    for (const id of changedSkills) await api.put(`/api/skill?id=${encodeURIComponent(id)}`, { content: skillText[id] })
    await refresh()
    toast('Kept the change')
    onClose()
  }

  return (
    <div className="enter fixed inset-0 z-40 flex flex-col bg-bg">
      <div className="flex h-14 shrink-0 items-center gap-3 border-b border-line px-6">
        <h2 className="text-[15px] font-semibold">Compare a change</h2>
        <span className="truncate text-sm text-faint">“{prompts.join(' → ')}”</span>
        <button onClick={onClose} className="ml-auto flex size-8 items-center justify-center rounded-lg text-xl text-muted hover:bg-hover hover:text-fg">×</button>
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-[400px_minmax(0,1fr)]">
        <div className="space-y-8 overflow-auto border-r border-line px-6 py-6">
          <section>
            <h3 className="text-sm font-medium">Change a tool description</h3>
            <select value={tool} onChange={(e) => setTool(e.target.value)} className={cx(inputCls, 'mono mt-2')}>
              {tools.map((t) => <option key={t.name} value={t.name}>{t.name}{changedTools.includes(t.name) ? '  • changed' : ''}</option>)}
            </select>
            <textarea value={desc[tool] ?? original(tool)} onChange={(e) => setDesc({ ...desc, [tool]: e.target.value })} rows={7} className={cx(inputCls, 'mt-2 resize-y leading-relaxed')} />
          </section>
          {host !== 'api' && (
            <section>
              <h3 className="text-sm font-medium">…or the skills that are installed</h3>
              <div className="mt-2 space-y-1">
                {skills.map((s) => (
                  <div key={s.id} className="flex items-center gap-2.5 text-sm">
                    <input type="checkbox" checked={bSkills.includes(s.id)} onChange={(e) => setBSkills((x) => (e.target.checked ? [...x, s.id] : x.filter((y) => y !== s.id)))} />
                    <span className="flex-1">{s.name}{changedSkills.includes(s.id) && <span className="ml-1.5 text-xs text-accent">edited</span>}</span>
                    <button onClick={() => setEditingSkill(editingSkill === s.id ? undefined : s.id)} className="text-xs text-faint hover:text-fg">{editingSkill === s.id ? 'done' : 'edit'}</button>
                  </div>
                ))}
              </div>
              {editingSkill && <textarea value={skillText[editingSkill] ?? skills.find((s) => s.id === editingSkill)?.content} onChange={(e) => setSkillText({ ...skillText, [editingSkill]: e.target.value })} rows={12} spellCheck={false} className={cx(inputCls, 'mono mt-2 resize-y text-[12.5px]')} />}
            </section>
          )}
          <section>
            <h3 className="text-sm font-medium">What counts as success</h3>
            <textarea value={criteria} onChange={(e) => setCriteria(e.target.value)} rows={2} className={cx(inputCls, 'mt-2 resize-y')} />
          </section>
          <section className="flex items-center gap-3 text-sm">
            <span className="font-medium">Runs per side</span>
            {[1, 3, 5].map((n) => (
              <button key={n} onClick={() => setTrials(n)} className={cx('h-7 w-8 rounded-lg', trials === n ? 'bg-hover text-fg' : 'text-faint hover:text-muted')}>{n}</button>
            ))}
            <span className="text-xs text-faint">agents vary run to run</span>
          </section>
          <Button variant="primary" className="w-full justify-center" onClick={() => void start()} disabled={running || !changes}>
            {running ? <><Spinner /> Running {trials * 2} real runs…</> : changes ? `Run before & after (${trials * 2} runs)` : 'Make a change to compare'}
          </Button>
        </div>
        <div className="overflow-auto px-8 py-6">
          {!run ? (
            <div className="mx-auto mt-24 max-w-sm text-center text-sm text-muted">Change one thing on the left. Studio runs the same conversation with and without it{host === 'claude-code' ? ' in real Claude Code' : host === 'codex' ? ' in real Codex' : ''}, then shows which did better.</div>
          ) : (
            <div className="mx-auto max-w-4xl">
              {run.a.result && run.b.result && <Scoreboard a={run.a.result} b={run.b.result} server={server} onApply={changes ? apply : undefined} />}
              {trials > 1 && (
                <div className="mb-4 flex items-center gap-1 text-sm">
                  <span className="mr-2 text-faint">Run</span>
                  {Array.from({ length: trials }, (_, i) => (
                    <button key={i} onClick={() => setView(i)} className={cx('h-7 w-8 rounded-lg', view === i ? 'bg-hover text-fg' : 'text-faint hover:text-muted')}>{i + 1}</button>
                  ))}
                </div>
              )}
              <div className="grid grid-cols-2 gap-10">
                {(['a', 'b'] as const).map((k) => {
                  const ev = run[k].events[view] ?? []
                  const { turns } = groupEvents(ev)
                  const t = run[k].result?.trials[view]
                  return (
                    <div key={k} className="min-w-0 space-y-5">
                      <div className="text-xs font-medium text-faint">{k === 'a' ? 'Before' : 'After'}</div>
                      {turns.map((turn, i) => <AgentTurn key={i} turn={turn} running={running && !t} compact server={server} skills={host !== 'api' ? [] : undefined} />)}
                      {!turns.length && running && <div className="flex items-center gap-2 text-sm text-faint"><Spinner /> waiting…</div>}
                      {t?.verdict && <div className={cx('text-xs', t.verdict.pass ? 'text-good' : 'text-bad')}>{t.verdict.pass ? 'Succeeded' : 'Failed'}: <span className="text-faint">{t.verdict.reason}</span></div>}
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function Scoreboard({ a, b, server, onApply }: { a: SideResult; b: SideResult; server: string; onApply?: () => void }) {
  const n = a.rates.total
  const row = (label: string, x: string, y: string, better: boolean | null) => (
    <div className="flex items-baseline border-b border-line py-2.5 text-sm">
      <span className="w-48 text-muted">{label}</span>
      <span className="w-32 tabular">{x}</span>
      <span className={cx('w-32 font-medium tabular', better === null ? '' : better ? 'text-good' : 'text-bad')}>{y}</span>
    </div>
  )
  const cmp = (x: number, y: number, higher = true) => (x === y ? null : higher ? y > x : y < x)
  const near = (x: number, y: number, higher = false) => (Math.abs(y - x) <= Math.max(1, Math.abs(x) * 0.1) ? null : cmp(x, y, higher))
  return (
    <div className="mb-10">
      <div className="flex items-baseline pb-2 text-xs text-faint">
        <span className="w-48" />
        <span className="w-32">Before</span>
        <span className="w-32">After</span>
        {onApply && <Button size="sm" variant="primary" className="ml-auto" onClick={onApply}>Keep the change</Button>}
      </div>
      <div className="border-t border-line" />
      {row('Succeeded', `${a.rates.passed}/${n}`, `${b.rates.passed}/${n}`, cmp(a.rates.passed, b.rates.passed))}
      {row(`Used ${server}`, `${a.rates.usedServer}/${n}`, `${b.rates.usedServer}/${n}`, cmp(a.rates.usedServer, b.rates.usedServer))}
      {(a.skillLoaded > 0 || b.skillLoaded > 0) && row('Loaded a skill', `${a.skillLoaded}/${n}`, `${b.skillLoaded}/${n}`, null)}
      {row('Tool calls (avg)', String(a.avg.toolCalls), String(b.avg.toolCalls), near(a.avg.toolCalls, b.avg.toolCalls))}
      {row('Tokens (avg)', fmt.n(a.avg.totalTokens), fmt.n(b.avg.totalTokens), near(a.avg.totalTokens, b.avg.totalTokens))}
      {a.costUsd + b.costUsd > 0 && row('Cost (total)', fmt.usd(a.costUsd), fmt.usd(b.costUsd), near(a.costUsd, b.costUsd))}
    </div>
  )
}
