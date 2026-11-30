import { useCallback, useEffect, useState } from 'react'
import { useApp } from '../lib/state'
import { api, fmt, type SkillLint, type SkillWithLint } from '../lib/api'
import { Button, Spinner, cx } from '../components/ui'
import { SkillEditor } from './SkillEditor'
import { SkillTests } from './SkillTests'

type LintResult = SkillWithLint['lint']

export function Skills() {
  const { state, toast, showTool, skillId, go, surfaceVersion, ticks } = useApp()
  const [skills, setSkills] = useState<SkillWithLint[]>([])
  const [content, setContent] = useState('')
  const [saved, setSaved] = useState('')
  const [lint, setLint] = useState<LintResult>()
  const [draft, setDraft] = useState<{ polished: boolean } | null>(null)
  const [busy, setBusy] = useState<'gen' | 'polish' | 'save' | null>(null)
  const [menu, setMenu] = useState(false)
  const [diskChanged, setDiskChanged] = useState<string | null>(null)

  const load = useCallback(async () => {
    const r = await api.get<{ skills: SkillWithLint[] }>('/api/skills')
    setSkills(r.skills)
    return r.skills
  }, [])

  useEffect(() => {
    void load().then((list) => {
      if (draft) return
      const s = list.find((x) => x.id === skillId) ?? list[0]
      if (!s) return
      if (s.id !== skillId) go('skills', { skill: s.id })
      setContent(s.content)
      setSaved(s.content)
    })
  }, [skillId, surfaceVersion]) // eslint-disable-line react-hooks/exhaustive-deps

  // Someone else changed the skill on disk (Claude in a terminal). Take it, unless there are unsaved edits here.
  useEffect(() => {
    if (!ticks.skills) return
    void load().then((list) => {
      const s = list.find((x) => x.id === skillId)
      if (!s || s.content === saved || draft) return
      if (content === saved) {
        setContent(s.content)
        setSaved(s.content)
        setDiskChanged(null)
        toast('Updated from disk')
      } else setDiskChanged(s.content)
    })
  }, [ticks.skills]) // eslint-disable-line react-hooks/exhaustive-deps

  const lintFn = useCallback(async (c: string): Promise<SkillLint[]> => {
    const r = await api.post<LintResult>('/api/skills/lint', { content: c })
    setLint(r)
    return r.issues
  }, [])

  const current = skills.find((s) => s.id === skillId)
  const dirty = !!draft || content !== saved

  const save = async () => {
    setBusy('save')
    try {
      if (draft) {
        const name = /name:\s*(.+)/.exec(content)?.[1]?.trim() ?? 'playbook'
        const s = await api.post<SkillWithLint>('/api/skills', { name, content })
        setDraft(null)
        await load()
        go('skills', { skill: s.id })
        toast(`Saved ${s.path}`)
      } else if (current) {
        await api.put(`/api/skill?id=${encodeURIComponent(current.id)}`, { content })
        setSaved(content)
        setDiskChanged(null)
        await load()
        toast('Saved')
      }
    } catch (e) {
      toast((e as Error).message, 'bad')
    } finally {
      setBusy(null)
    }
  }

  const generate = async (polish: boolean) => {
    setMenu(false)
    setBusy(polish ? 'polish' : 'gen')
    try {
      const r = await api.post<{ content: string; polished: boolean }>('/api/skills/generate', { polish })
      setDraft({ polished: r.polished })
      setContent(r.content)
    } catch (e) {
      toast((e as Error).message, 'bad')
    } finally {
      setBusy(null)
    }
  }

  const create = async () => {
    setMenu(false)
    const name = prompt('Name your skill')
    if (!name) return
    try {
      const s = await api.post<SkillWithLint>('/api/skills', { name })
      await load()
      go('skills', { skill: s.id })
    } catch (e) {
      toast((e as Error).message, 'bad')
    }
  }

  const errors = lint?.issues.filter((i) => i.severity === 'error').length ?? 0
  const warnings = (lint?.issues.length ?? 0) - errors
  const tools = state?.surface?.tools ?? []

  return (
    <div className="flex h-full">
      <aside className="flex w-56 shrink-0 flex-col border-r border-line">
        <div className="relative flex h-12 items-center px-4">
          <span className="text-sm font-medium">Skills</span>
          <button onClick={() => setMenu((v) => !v)} className="ml-auto flex size-7 items-center justify-center rounded-lg text-lg text-muted hover:bg-hover hover:text-fg">+</button>
          {menu && (
            <>
              <div className="fixed inset-0 z-10" onClick={() => setMenu(false)} />
              <div className="enter absolute top-11 right-3 z-20 w-60 rounded-xl border border-line-strong bg-panel p-1.5 text-sm" style={{ boxShadow: 'var(--shadow)' }}>
                <button onClick={() => void create()} className="w-full rounded-lg px-3 py-2 text-left hover:bg-hover">Blank skill</button>
                <button onClick={() => void generate(false)} className="w-full rounded-lg px-3 py-2 text-left hover:bg-hover">
                  Draft from {state?.surface?.server.name}’s tools
                  <span className="block text-xs text-faint">Workflows, overlaps and dead ends, pre-written</span>
                </button>
              </div>
            </>
          )}
        </div>
        <div className="flex-1 overflow-auto px-2 pb-4">
          {draft && <div className="mb-1 rounded-lg bg-accent-soft px-3 py-2 text-sm text-accent">New draft</div>}
          {skills.map((s) => {
            const errs = s.lint.issues.filter((i) => i.severity === 'error').length
            return (
              <button key={s.id} onClick={() => (setDraft(null), go('skills', { skill: s.id }))} className={cx('block w-full rounded-lg px-3 py-2 text-left', !draft && s.id === skillId ? 'bg-hover' : 'hover:bg-hover/60')}>
                <div className="flex items-center gap-2 text-sm">
                  <span className="truncate">{s.name}</span>
                  {errs > 0 && <span className="ml-auto size-1.5 shrink-0 rounded-full bg-bad" title={`${errs} problem${errs > 1 ? 's' : ''}`} />}
                </div>
                <div className="mt-0.5 line-clamp-2 text-xs text-faint">{s.description || 'No description'}</div>
              </button>
            )
          })}
          {!skills.length && !draft && (
            <div className="px-3 py-6 text-sm text-faint">
              No skills yet.{' '}
              <button onClick={() => void generate(false)} className="text-accent hover:underline">Draft one from your tools</button>
            </div>
          )}
        </div>
      </aside>

      <section className="flex min-w-0 flex-1 flex-col">
        {draft ? (
          <div className="flex h-12 shrink-0 items-center gap-3 border-b border-line bg-accent-soft px-5 text-sm">
            <span className="font-medium text-accent">{draft.polished ? 'Draft, rewritten by the model' : 'Draft from your tools'}</span>
            <span className="text-muted">Edit it, then save it as a skill.</span>
            <div className="ml-auto flex items-center gap-1.5">
              {!draft.polished && <Button size="sm" variant="ghost" onClick={() => void generate(true)} disabled={!!busy || !state?.keys[state.settings.provider]}>{busy === 'polish' ? <Spinner /> : null} Tighten with {state?.settings.provider === 'openai' ? 'GPT' : 'Claude'}</Button>}
              <Button size="sm" variant="ghost" onClick={() => (setDraft(null), setContent(saved))}>Discard</Button>
              <Button size="sm" variant="primary" onClick={() => void save()} disabled={!!busy}>Save as skill</Button>
            </div>
          </div>
        ) : (
          current && (
            <div className="flex h-12 shrink-0 items-center gap-3 px-5">
              <span className="font-medium">{current.name}</span>
              <span className="mono truncate text-xs text-faint">{current.id}</span>
              <div className="ml-auto flex items-center gap-2">
                {diskChanged !== null && (
                  <span className="flex items-center gap-2 text-xs text-warn">
                    Changed on disk
                    <button className="text-fg hover:underline" onClick={() => (setContent(diskChanged), setSaved(diskChanged), setDiskChanged(null))}>
                      Load it
                    </button>
                  </span>
                )}
                {dirty ? <Button size="sm" variant="primary" onClick={() => void save()} kbd="⌘S" disabled={!!busy}>Save</Button> : <span className="text-xs text-faint">Saved</span>}
              </div>
            </div>
          )
        )}
        <div className="min-h-0 flex-1">
          {busy === 'gen' ? (
            <div className="flex h-full items-center justify-center gap-2 text-sm text-muted"><Spinner /> Reading the tools…</div>
          ) : current || draft ? (
            <SkillEditor value={content} onChange={setContent} tools={tools} onOpenTool={showTool} onSave={() => void save()} lint={lintFn} />
          ) : null}
        </div>
        {(current || draft) && lint && (
          <div className="flex h-9 shrink-0 items-center gap-4 overflow-hidden border-t border-line px-5 text-xs whitespace-nowrap text-faint">
            {errors + warnings === 0 ? <span className="text-good">No problems</span> : <span className={errors ? 'text-bad' : 'text-warn'} title="Hover the underlined text">{errors + warnings} problem{errors + warnings > 1 ? 's' : ''}</span>}
            <span>{lint.referenced.length}/{tools.length} tools linked</span>
            <span title="Name + description are always in context; the body loads when the skill is used">~{fmt.n(lint.tokens.description)} tok listed · ~{fmt.n(lint.tokens.body)} when loaded</span>
            <span className="ml-auto truncate">` links a tool · ⌘-click opens</span>
          </div>
        )}
      </section>
      {current && !draft && (
        <aside className="w-[400px] shrink-0 border-l border-line">
          <SkillTests skillId={current.id} skillName={current.name} content={content} dirty={dirty} />
        </aside>
      )}
    </div>
  )
}
