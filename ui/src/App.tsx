import { useEffect, useMemo, useState } from 'react'
import { AppProvider, useApp, type View } from './lib/state'
import { api, fmt } from './lib/api'
import { Badge, Button, Field, Kbd, Modal, cx, inputCls } from './components/ui'
import { Overview } from './views/Overview'
import { Playground } from './views/Playground'
import { Skills } from './views/Skills'
import { Tests } from './views/Tests'
import { ToolSheet } from './views/ToolSheet'
import { Connect } from './views/Connect'

const TABS: { id: View; label: string; key: string }[] = [
  { id: 'overview', label: 'Overview', key: '1' },
  { id: 'playground', label: 'Playground', key: '2' },
  { id: 'skills', label: 'Skills', key: '3' },
  { id: 'tests', label: 'Tests', key: '4' },
]

export default function App() {
  return (
    <AppProvider>
      <Shell />
    </AppProvider>
  )
}

function useTheme() {
  const [theme, setTheme] = useState(() => document.documentElement.dataset.theme ?? 'dark')
  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try {
      localStorage.setItem('studio-theme', theme)
    } catch {
      /* storage blocked */
    }
  }, [theme])
  return [theme, () => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))] as const
}

function Shell() {
  const app = useApp()
  const [theme, toggleTheme] = useTheme()
  const [palette, setPalette] = useState(false)
  const [serverMenu, setServerMenu] = useState(false)
  const [switching, setSwitching] = useState(false)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement
      const typing = t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable || !!t.closest('.cm-editor')
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault()
        setPalette((p) => !p)
        return
      }
      if (e.key === 'Escape') {
        app.showTool(undefined)
        setServerMenu(false)
      }
      if (typing || e.metaKey || e.ctrlKey || e.altKey) return
      const tab = TABS.find((n) => n.key === e.key)
      if (tab) app.go(tab.id)
      else if (e.key === 'r') void app.reconnect()
      else if (e.key === 't') toggleTheme()
      else if (e.key === ',') app.setSettingsOpen(true)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [app, toggleTheme])

  const conn = app.state?.connection
  const s = app.state?.surface
  const choosing = !!conn?.unset || switching
  const dot = conn?.status === 'connected' ? 'bg-good' : conn?.status === 'connecting' ? 'bg-warn pulse' : conn?.status === 'error' ? 'bg-bad' : 'bg-faint'

  return (
    <div className="flex h-full flex-col">
      <header className="relative z-20 flex h-12 shrink-0 items-center gap-4 border-b border-line px-4">
        <div className="flex items-center gap-2">
          <div className="flex size-6 items-center justify-center rounded-md bg-accent text-xs font-bold text-white">A</div>
        </div>
        <div className="relative">
          <button onClick={() => setServerMenu((v) => !v)} className="flex h-8 items-center gap-2 rounded-lg px-2.5 text-sm hover:bg-hover">
            <span className={cx('size-2 rounded-full', dot)} />
            <span className="font-medium">{conn?.unset ? 'No server' : s?.server.name ?? conn?.name ?? conn?.status ?? '…'}</span>
            {s && <span className="text-faint">v{s.server.version}</span>}
            <span className="text-faint">▾</span>
          </button>
          {serverMenu && <ServerMenu onClose={() => setServerMenu(false)} onSwitch={() => (setServerMenu(false), setSwitching(true))} />}
        </div>
        <nav className={cx('absolute left-1/2 flex -translate-x-1/2 items-center gap-1', conn?.unset && 'invisible')}>
          {TABS.map((t) => (
            <button key={t.id} onClick={() => app.go(t.id)} className={cx('h-8 rounded-lg px-3 text-sm transition-colors', app.view === t.id ? 'bg-hover font-medium text-fg' : 'text-muted hover:text-fg')}>
              {t.label}
            </button>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-1">
          <LiveBadge />
          <button onClick={() => setPalette(true)} className="flex h-8 items-center gap-2 rounded-lg px-2.5 text-sm text-faint hover:bg-hover hover:text-muted">
            Search <Kbd>⌘K</Kbd>
          </button>
          <button onClick={toggleTheme} title="Theme (T)" className="flex size-8 items-center justify-center rounded-lg text-muted hover:bg-hover hover:text-fg">
            {theme === 'dark' ? '☾' : '☀'}
          </button>
          <button onClick={() => app.setSettingsOpen(true)} title="Settings (,)" className="flex size-8 items-center justify-center rounded-lg text-muted hover:bg-hover hover:text-fg">
            ⚙
          </button>
        </div>
      </header>

      {conn?.status === 'error' && !choosing && (
        <div className="flex items-center gap-3 border-b border-line bg-bad-soft px-5 py-2 text-sm">
          <span className="text-bad">Can't reach the server.</span>
          <span className="truncate text-muted">{conn.error}</span>
          <button className="ml-auto shrink-0 text-sm font-medium text-fg hover:underline" onClick={() => void app.reconnect()}>
            Retry
          </button>
          <button className="shrink-0 text-sm text-muted hover:text-fg hover:underline" onClick={() => setSwitching(true)}>
            Switch server
          </button>
        </div>
      )}

      <main className="relative min-h-0 flex-1">
        {!app.state ? (
          <div className="flex h-full items-center justify-center text-muted">Loading…</div>
        ) : choosing ? (
          <>
            <Connect onDone={() => setSwitching(false)} />
            {switching && !conn?.unset && (
              <button onClick={() => setSwitching(false)} className="absolute top-4 right-5 text-sm text-muted hover:text-fg">
                Cancel
              </button>
            )}
          </>
        ) : (
          <>
            {app.view === 'overview' && <Overview />}
            {/* Stays mounted, so a chat (and any run in progress) is still there when you come back. */}
            <div className={app.view === 'playground' ? 'h-full' : 'hidden'}>
              <Playground />
            </div>
            {app.view === 'skills' && <Skills />}
            {app.view === 'tests' && <Tests />}
          </>
        )}
        <ToolSheet />
      </main>

      <Palette open={palette} onClose={() => setPalette(false)} toggleTheme={toggleTheme} />
      <Settings />
      <div className="pointer-events-none fixed bottom-5 left-1/2 z-50 flex -translate-x-1/2 flex-col items-center gap-2">
        {app.toasts.map((t) => (
          <div key={t.id} className={cx('enter rounded-full border bg-panel px-4 py-1.5 text-sm shadow-lg', t.tone === 'bad' ? 'border-bad/40 text-bad' : 'border-line-strong text-fg')}>
            {t.text}
          </div>
        ))}
      </div>
    </div>
  )
}

/** A test run going on outside the UI (Claude in a terminal, CI): visible from every tab. */
function LiveBadge() {
  const { live, go } = useApp()
  const running = live.filter((r) => !r.done)
  if (!running.length) return null
  const done = running.reduce((a, r) => a + r.tests.reduce((b, t) => b + t.trials.length, 0), 0)
  const total = running.reduce((a, r) => a + r.tests.reduce((b, t) => b + t.total, 0), 0)
  return (
    <button onClick={() => go('tests')} className="flex h-8 items-center gap-2 rounded-lg px-2.5 text-sm text-muted hover:bg-hover hover:text-fg">
      <span className="size-2 rounded-full bg-warn pulse" />
      Running {done}/{total} runs {running.every((r) => r.source === 'ci') ? 'in CI' : 'from terminal'}
    </button>
  )
}

function ServerMenu({ onClose, onSwitch }: { onClose: () => void; onSwitch: () => void }) {
  const app = useApp()
  const c = app.state?.connection
  const s = app.state?.surface
  return (
    <>
      <div className="fixed inset-0" onClick={onClose} />
      <div className="enter absolute left-0 top-10 w-80 rounded-xl border border-line-strong bg-panel p-1.5 text-sm" style={{ boxShadow: 'var(--shadow)' }}>
        <div className="px-2.5 py-2">
          <div className="font-medium">{s?.server.name ?? c?.name ?? 'Not connected'}</div>
          <div className="mono mt-0.5 truncate text-xs text-faint" title={c?.label}>{c?.demo ? 'Built-in demo server (stdio)' : c?.label}</div>
          {c?.connectedAt && <div className="mt-1 text-xs text-faint">Connected {fmt.ago(c.connectedAt)} · reloads automatically when the server changes</div>}
        </div>
        <button onClick={() => (onClose(), void app.reconnect())} className="flex h-8 w-full items-center rounded-lg px-2.5 hover:bg-hover">
          Reconnect <Kbd className="ml-auto">R</Kbd>
        </button>
        <button onClick={onSwitch} className="flex h-8 w-full items-center rounded-lg px-2.5 hover:bg-hover">
          Switch server…
        </button>
        {!!c?.stderr.length && (
          <details className="px-2.5 py-1.5 text-xs text-muted">
            <summary className="cursor-pointer">Server logs</summary>
            <pre className="mono mt-1 max-h-48 overflow-auto whitespace-pre-wrap text-faint">{c.stderr.slice(-40).join('\n')}</pre>
          </details>
        )}
      </div>
    </>
  )
}

function Palette({ open, onClose, toggleTheme }: { open: boolean; onClose: () => void; toggleTheme: () => void }) {
  const app = useApp()
  const [q, setQ] = useState('')
  const [sel, setSel] = useState(0)
  useEffect(() => {
    if (open) setQ(''), setSel(0)
  }, [open])
  const items = useMemo(() => {
    const base: { label: string; hint: string; run: () => void; mono?: boolean }[] = [
      ...TABS.map((n) => ({ label: n.label, hint: n.key, run: () => app.go(n.id) })),
      ...(app.state?.surface?.tools ?? []).map((t) => ({ label: t.name, hint: 'tool', mono: true, run: () => app.showTool(t.name) })),
      { label: 'Reconnect server', hint: 'R', run: () => void app.reconnect() },
      { label: 'Toggle theme', hint: 'T', run: toggleTheme },
      { label: 'Settings & API keys', hint: ',', run: () => app.setSettingsOpen(true) },
    ]
    const needle = q.toLowerCase()
    return base.filter((i) => i.label.toLowerCase().includes(needle)).slice(0, 10)
  }, [q, app, toggleTheme])
  if (!open) return null
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 pt-[16vh]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="enter w-full max-w-lg overflow-hidden rounded-2xl border border-line-strong bg-panel" style={{ boxShadow: 'var(--shadow)' }}>
        <input
          autoFocus
          value={q}
          onChange={(e) => (setQ(e.target.value), setSel(0))}
          onKeyDown={(e) => {
            if (e.key === 'Escape') onClose()
            if (e.key === 'ArrowDown') e.preventDefault(), setSel((s) => Math.min(items.length - 1, s + 1))
            if (e.key === 'ArrowUp') e.preventDefault(), setSel((s) => Math.max(0, s - 1))
            if (e.key === 'Enter' && items[sel]) items[sel].run(), onClose()
          }}
          placeholder="Jump to a tool, page or action…"
          className="h-12 w-full border-b border-line bg-transparent px-5 text-[15px] outline-none placeholder:text-faint"
        />
        <div className="max-h-80 overflow-auto p-1.5">
          {items.map((i, k) => (
            <button key={i.label} onMouseEnter={() => setSel(k)} onClick={() => (i.run(), onClose())} className={cx('flex h-9 w-full items-center rounded-lg px-3 text-left text-sm', k === sel ? 'bg-hover text-fg' : 'text-muted')}>
              <span className={i.mono ? 'mono' : ''}>{i.label}</span>
              <span className="ml-auto text-xs text-faint">{i.hint}</span>
            </button>
          ))}
          {!items.length && <div className="px-3 py-6 text-center text-sm text-faint">No matches</div>}
        </div>
      </div>
    </div>
  )
}

const MODELS = { anthropic: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], openai: ['gpt-5', 'gpt-5-mini', 'gpt-4.1'] }

function Settings() {
  const app = useApp()
  const s = app.state
  const [draft, setDraft] = useState(s?.settings)
  const [keys, setKeys] = useState({ anthropicApiKey: '', openaiApiKey: '' })
  useEffect(() => {
    if (app.settingsOpen) setDraft(s?.settings)
  }, [app.settingsOpen, s?.settings])
  if (!s || !draft) return null
  const save = async () => {
    await api.put('/api/settings', draft)
    if (keys.anthropicApiKey || keys.openaiApiKey) await api.put('/api/secrets', keys)
    setKeys({ anthropicApiKey: '', openaiApiKey: '' })
    await app.refresh()
    app.setSettingsOpen(false)
    app.toast('Settings saved')
  }
  return (
    <Modal open={app.settingsOpen} onClose={() => app.setSettingsOpen(false)} title="Settings" width="max-w-xl">
      <div className="max-h-[70vh] space-y-6 overflow-auto p-5">
        <section className="space-y-3">
          <h3 className="text-sm font-medium">Where agents run</h3>
          <div className="grid grid-cols-3 gap-3">
            <Field label="Agent">
              <select className={inputCls} value={draft.host} onChange={(e) => setDraft({ ...draft, host: e.target.value as typeof draft.host })}>
                <option value="claude-code">Claude Code (real)</option>
                <option value="codex">Codex (real)</option>
                <option value="api">Bare model (your tools only)</option>
              </select>
            </Field>
            <Field label="Claude Code model" hint="Empty = your Claude Code default">
              <input className={inputCls} list="cc-models" placeholder="default" value={draft.hostModel} onChange={(e) => setDraft({ ...draft, hostModel: e.target.value })} />
              <datalist id="cc-models">{['opus', 'sonnet', 'haiku', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'].map((m) => <option key={m} value={m} />)}</datalist>
            </Field>
            <Field label="Codex model" hint="Empty = your Codex default">
              <input className={inputCls} placeholder="default" value={draft.codexModel} onChange={(e) => setDraft({ ...draft, codexModel: e.target.value })} />
            </Field>
          </div>
          <Field label="Agent setup">
            <select className={inputCls} value={draft.hostSetup} onChange={(e) => setDraft({ ...draft, hostSetup: e.target.value as typeof draft.hostSetup })}>
              <option value="clean">Clean: only your server and skills, plus the agent’s built-ins</option>
              <option value="mine">Mine: also my own MCP servers, skills and settings (harder competition)</option>
            </select>
          </Field>
          <div className="grid grid-cols-3 gap-3">
            <Field label="Runs per test">
              <input type="number" min={1} max={10} className={inputCls} value={draft.trials} onChange={(e) => setDraft({ ...draft, trials: Number(e.target.value) })} />
            </Field>
            <Field label="Budget cap per run ($)">
              <input type="number" min={0.1} step={0.5} className={inputCls} value={draft.maxBudgetUsd} onChange={(e) => setDraft({ ...draft, maxBudgetUsd: Number(e.target.value) })} />
            </Field>
            <Field label="Max steps per message">
              <input type="number" min={1} max={60} className={inputCls} value={draft.maxTurns} onChange={(e) => setDraft({ ...draft, maxTurns: Number(e.target.value) })} />
            </Field>
          </div>
          <Field label="Reset command (optional)" hint="Runs before every test run. Each run already gets a fresh copy of a stdio server; use this when data lives elsewhere, e.g. npm run db:seed">
            <input className={cx(inputCls, 'mono')} placeholder="npm run db:seed" value={draft.resetCommand} onChange={(e) => setDraft({ ...draft, resetCommand: e.target.value })} />
          </Field>
        </section>
        <section className="space-y-3 border-t border-line pt-5">
          <h3 className="text-sm font-medium">Bare model <span className="font-normal text-faint">(optional, for isolating tool design)</span></h3>
          <div className="grid grid-cols-3 gap-3">
            <Field label="Provider">
              <select className={inputCls} value={draft.provider} onChange={(e) => setDraft({ ...draft, provider: e.target.value as 'anthropic' | 'openai', model: MODELS[e.target.value as 'anthropic' | 'openai'][0]! })}>
                <option value="anthropic">Anthropic</option>
                <option value="openai">OpenAI</option>
              </select>
            </Field>
            <Field label="Model">
              <input className={inputCls} list="models" value={draft.model} onChange={(e) => setDraft({ ...draft, model: e.target.value })} />
              <datalist id="models">{MODELS[draft.provider].map((m) => <option key={m} value={m} />)}</datalist>
            </Field>
            <Field label="Effort">
              <select className={inputCls} value={draft.effort} onChange={(e) => setDraft({ ...draft, effort: e.target.value as typeof draft.effort })}>
                {['low', 'medium', 'high', 'xhigh', 'max'].map((x) => <option key={x}>{x}</option>)}
              </select>
            </Field>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Anthropic API key" hint={s.keys.anthropicFromEnv ? 'From ANTHROPIC_API_KEY' : s.keys.anthropic ? 'Saved locally' : 'Not set'}>
              <input type="password" className={inputCls} placeholder={s.keys.anthropic ? '••••••••' : 'sk-ant-…'} value={keys.anthropicApiKey} onChange={(e) => setKeys({ ...keys, anthropicApiKey: e.target.value })} />
            </Field>
            <Field label="OpenAI API key" hint={s.keys.openaiFromEnv ? 'From OPENAI_API_KEY' : s.keys.openai ? 'Saved locally' : 'Not set'}>
              <input type="password" className={inputCls} placeholder={s.keys.openai ? '••••••••' : 'sk-…'} value={keys.openaiApiKey} onChange={(e) => setKeys({ ...keys, openaiApiKey: e.target.value })} />
            </Field>
          </div>
          <div className="text-xs text-faint">
            Stored in <span className="mono">{s.storeDir}</span> <Badge>gitignored</Badge>
          </div>
        </section>
      </div>
      <div className="flex justify-end gap-2 border-t border-line px-5 py-3">
        <Button variant="ghost" onClick={() => app.setSettingsOpen(false)}>Cancel</Button>
        <Button variant="primary" onClick={() => void save()}>Save</Button>
      </div>
    </Modal>
  )
}
