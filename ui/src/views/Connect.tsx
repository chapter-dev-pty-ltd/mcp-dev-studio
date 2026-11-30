// The first screen when the studio doesn't know which server to open:
// servers found in this project, a field for anything else, and the demo.
import { useEffect, useState } from 'react'
import { useApp } from '../lib/state'
import { api, type ServerCandidate, type DiscoverResponse, type HostInfo } from '../lib/api'
import { Button, Spinner, cx, inputCls } from '../components/ui'

export function Connect({ onDone }: { onDone?: () => void }) {
  const app = useApp()
  const [data, setData] = useState<DiscoverResponse>()
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<{ key: string; text: string }>()
  const [tokens, setTokens] = useState<Record<string, string>>({})
  const [mode, setMode] = useState<'command' | 'url'>('command')
  const [manual, setManual] = useState({ command: '', url: '', token: '' })

  const load = () => api.get<DiscoverResponse>('/api/discover').then(setData, () => setData({ project: '', candidates: [], agents: [], saved: false }))
  useEffect(() => void load(), [])

  const connect = async (key: string, body: Record<string, unknown>) => {
    setBusy(key)
    setError(undefined)
    try {
      await api.post('/api/connect', body)
      await app.refresh()
      app.go('overview')
      onDone?.()
    } catch (e) {
      setError({ key, text: (e as Error).message })
    } finally {
      setBusy(undefined)
    }
  }

  const local = data?.candidates.filter((c) => c.local) ?? []
  const remote = data?.candidates.filter((c) => !c.local) ?? []
  const log = app.state?.connection.stderr.slice(-6) ?? []

  return (
    <div className="h-full overflow-auto">
      <div className="mx-auto max-w-xl px-6 pt-16 pb-24">
        <h1 className="text-2xl font-semibold tracking-tight">Open your MCP server</h1>
        <p className="mt-2 text-[15px] text-muted">
          MCP Dev Studio shows what agents can do with it, runs them against it in real Claude Code, and tests your skills.
          {data?.project && <span className="mono mt-1 block truncate text-xs text-faint">{data.project}</span>}
        </p>

        {!data ? (
          <div className="mt-10 flex items-center gap-2 text-sm text-muted">
            <Spinner /> Looking for servers in this project…
          </div>
        ) : (
          <>
            {local.length > 0 && (
              <Section title="Found in this project">
                {local.map((c, i) => (
                  <Row key={c.id} c={c} primary={c.id === data.suggested || (!data.suggested && i === 0)} busy={busy === c.id} disabled={!!busy} token={tokens[c.id] ?? ''} onToken={(v) => setTokens({ ...tokens, [c.id]: v })} onConnect={() => void connect(c.id, { id: c.id, token: tokens[c.id] })} error={error?.key === c.id ? error.text : undefined} log={busy === c.id ? log : []} />
                ))}
              </Section>
            )}

            <Section title={local.length ? 'Somewhere else' : 'Your server'}>
              <div className="rounded-xl border border-line p-4">
                <div className="mb-3 flex gap-1">
                  {(['command', 'url'] as const).map((m) => (
                    <button key={m} onClick={() => setMode(m)} className={cx('rounded-md px-2.5 py-1 text-sm', mode === m ? 'bg-raised text-fg' : 'text-faint hover:text-muted')}>
                      {m === 'command' ? 'Command (stdio)' : 'URL (HTTP)'}
                    </button>
                  ))}
                </div>
                <form
                  className="space-y-2"
                  onSubmit={(e) => {
                    e.preventDefault()
                    void connect('manual', mode === 'command' ? { command: manual.command } : { url: manual.url, token: manual.token })
                  }}
                >
                  {mode === 'command' ? (
                    <input autoFocus={!local.length} className={cx(inputCls, 'mono h-9')} placeholder="node ./server.js" value={manual.command} onChange={(e) => setManual({ ...manual, command: e.target.value })} />
                  ) : (
                    <>
                      <input autoFocus className={cx(inputCls, 'mono h-9')} placeholder="http://localhost:3000/mcp" value={manual.url} onChange={(e) => setManual({ ...manual, url: e.target.value })} />
                      <input type="password" className={cx(inputCls, 'h-9')} placeholder="Bearer token (if it needs one)" value={manual.token} onChange={(e) => setManual({ ...manual, token: e.target.value })} />
                    </>
                  )}
                  <div className="flex items-center gap-3 pt-1">
                    <Button variant={local.length ? 'subtle' : 'primary'} disabled={!!busy || !(mode === 'command' ? manual.command.trim() : manual.url.trim())}>
                      {busy === 'manual' ? <Spinner /> : null} Connect
                    </Button>
                    <span className="text-xs text-faint">Runs from {data.project ? 'this folder' : 'the current folder'}. Remembered for next time.</span>
                  </div>
                  {busy === 'manual' && <Log lines={log} />}
                  {error?.key === 'manual' && <ErrorText text={error.text} />}
                </form>
              </div>
            </Section>

            {remote.length > 0 && (
              <Section title="Other servers in your config" hint="Remote. Anything you run here calls them for real.">
                {remote.map((c) => (
                  <Row key={c.id} c={c} busy={busy === c.id} disabled={!!busy} token={tokens[c.id] ?? ''} onToken={(v) => setTokens({ ...tokens, [c.id]: v })} onConnect={() => void connect(c.id, { id: c.id, token: tokens[c.id] })} error={error?.key === c.id ? error.text : undefined} log={[]} />
                ))}
              </Section>
            )}

            <div className="mt-8 text-sm text-muted">
              No server yet?{' '}
              <button disabled={!!busy} onClick={() => void connect('demo', { demo: true })} className="font-medium text-fg hover:underline">
                Try the demo
              </button>
              <span className="text-faint">, a deliberately messy CRM and billing server.</span>
              {busy === 'demo' && <Spinner className="ml-2 inline-block" />}
              {error?.key === 'demo' && <ErrorText text={error.text} />}
            </div>

            <AgentStatus agents={data.agents} />
          </>
        )}
      </div>
    </div>
  )
}

function Section({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="mt-10">
      <h2 className="text-sm font-medium text-faint">
        {title}
        {hint && <span className="ml-2 font-normal">{hint}</span>}
      </h2>
      <div className="mt-3 space-y-2">{children}</div>
    </section>
  )
}

function Row({ c, primary, busy, disabled, token, onToken, onConnect, error, log }: { c: ServerCandidate; primary?: boolean; busy: boolean; disabled: boolean; token: string; onToken: (v: string) => void; onConnect: () => void; error?: string; log: string[] }) {
  const http = c.target.kind === 'http'
  const needsStart = http && c.local && c.running === false
  // Remote servers only ask once they've refused us, so the list stays quiet.
  const askToken = c.target.kind === 'http' && (c.needsToken || (!c.local && !c.target.hasHeaders && !!error))
  const where = c.target.kind === 'http' ? c.target.url : c.target.command
  return (
    <div className={cx('rounded-xl border p-4', primary ? 'border-line-strong bg-panel' : 'border-line')}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <span className="font-medium">{c.name}</span>
            <span className="text-xs text-faint">{c.from}</span>
          </div>
          <div className="mono mt-1 truncate text-xs text-muted" title={where}>{where}</div>
          <div className="mt-1.5 text-xs text-faint">
            {http && c.local && c.running && !c.needsToken && <><span className="mr-1.5 inline-block size-1.5 rounded-full bg-good align-middle" />Running</>}
            {http && c.local && c.needsToken && <><span className="mr-1.5 inline-block size-1.5 rounded-full bg-warn align-middle" />Running, wants a token</>}
            {needsStart && (c.start ? <>Not running. Starts with <span className="mono text-muted">{c.start.command}</span></> : <>Not running. Start it, then connect.</>)}
            {!http && (c.declared ? 'Starts a fresh copy for the studio' : 'Guessed from the package. Check the command before connecting')}
          </div>
        </div>
        <Button variant={primary ? 'primary' : 'subtle'} disabled={disabled || (needsStart && !c.start)} onClick={onConnect}>
          {busy ? <Spinner /> : null}
          {needsStart && c.start ? 'Start and connect' : 'Connect'}
        </Button>
      </div>
      {askToken && (
        <input type="password" className={cx(inputCls, 'mt-3 h-9')} placeholder={c.needsToken ? 'Paste a token for this server' : 'Bearer token (if it needs one)'} value={token} onChange={(e) => onToken(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && onConnect()} />
      )}
      {busy && <Log lines={log} />}
      {error && <ErrorText text={error} />}
    </div>
  )
}

function Log({ lines }: { lines: string[] }) {
  if (!lines.length) return null
  return <pre className="mono mt-3 max-h-32 overflow-auto rounded-lg bg-raised px-3 py-2 text-[11.5px] leading-relaxed whitespace-pre-wrap text-faint">{lines.join('\n')}</pre>
}

function ErrorText({ text }: { text: string }) {
  const [first, ...rest] = text.split('\n')
  return (
    <div className="mt-3 text-sm">
      <div className="text-bad">{first}</div>
      {rest.join('\n').trim() && <pre className="mono mt-2 max-h-40 overflow-auto rounded-lg bg-raised px-3 py-2 text-[11.5px] whitespace-pre-wrap text-muted">{rest.join('\n').trim()}</pre>}
    </div>
  )
}

function AgentStatus({ agents }: { agents: HostInfo[] }) {
  const ready = agents.filter((a) => a.available)
  const missing = agents.find((a) => !a.available && /signed in/.test(a.detail)) ?? agents[0]
  return (
    <div className="mt-12 border-t border-line pt-5 text-sm">
      {ready.length ? (
        <div className="text-faint">
          <span className="mr-1.5 inline-block size-1.5 rounded-full bg-good align-middle" />
          Agents run in {ready.map((a) => `${a.label} ${a.detail.split(' ')[0]}`).join(' and ')}, on your plan.
        </div>
      ) : (
        <div>
          <div className="text-muted">
            <span className="mr-1.5 inline-block size-1.5 rounded-full bg-warn align-middle" />
            Agents run in Claude Code or Codex. {missing?.detail} You can look around without one.
          </div>
          {missing?.fix && <pre className="mono mt-2 rounded-lg bg-raised px-3 py-2 text-xs text-muted">{missing.fix}</pre>}
        </div>
      )}
    </div>
  )
}
