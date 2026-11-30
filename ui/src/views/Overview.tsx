// The home page: a short, plain-language read of the agent surface.
import { useState } from 'react'
import { useApp } from '../lib/state'
import { api, fmt } from '../lib/api'
import { Empty, Spinner, cx } from '../components/ui'


export function Overview() {
  const { state, analysis, showTool, refresh, toast, go } = useApp()
  const [measuring, setMeasuring] = useState(false)
  const s = state?.surface
  if (!s || !analysis) return <Empty title="Waiting for the server">Studio will read the surface as soon as it connects.</Empty>

  const costs = [...analysis.costs].sort((a, b) => b.total - a.total)

  const measure = async () => {
    setMeasuring(true)
    try {
      await api.post('/api/tokens/exact')
      await refresh()
    } catch (e) {
      toast((e as Error).message, 'bad')
    } finally {
      setMeasuring(false)
    }
  }

  return (
    <div className="h-full overflow-auto">
      <div className="mx-auto max-w-3xl px-8 pt-14 pb-24">
        <h1 className="text-[28px] font-semibold tracking-tight">{s.server.name}</h1>
        <p className="mt-2 text-[15px] leading-relaxed text-muted">
          {s.tools.length} tools{s.resources.length ? `, ${s.resources.length} resources` : ''}. Agents pay{' '}
          <span className="text-fg">
            {analysis.budget.exact ? '' : '~'}
            {fmt.n(analysis.budget.total)} tokens
          </span>{' '}
          to load them before the user says anything
          {!analysis.budget.exact && state?.keys.anthropic && (
            <button onClick={() => void measure()} className="ml-1.5 text-sm text-accent hover:underline">
              {measuring ? <Spinner /> : 'measure exactly'}
            </button>
          )}
          .
        </p>
        <button onClick={() => go('playground')} className="mt-4 text-sm font-medium text-accent hover:underline">
          See an agent use it →
        </button>

        <section className="mt-12">
          <div className="flex items-baseline">
            <h2 className="text-sm font-medium text-faint">Tools</h2>
            <span className="ml-auto text-xs text-faint">tokens each tool costs on every request</span>
          </div>
          <div className="mt-3 divide-y divide-line border-y border-line">
            {costs.map((c) => {
              const t = s.tools.find((x) => x.name === c.name)!
              const issues = analysis.lint.filter((l) => l.tools.includes(c.name) && l.severity !== 'info').length
              const heavy = c.total > 400
              return (
                <button key={c.name} onClick={() => showTool(c.name)} className="group flex w-full items-baseline gap-4 py-2.5 text-left">
                  <span className="mono w-48 shrink-0 truncate text-fg group-hover:text-accent">{c.name}</span>
                  <span className="min-w-0 flex-1 truncate text-sm text-faint">{firstSentence(t.description)}</span>
                  {issues > 0 && <span className="text-xs text-warn">{issues} issue{issues > 1 ? 's' : ''}</span>}
                  <span className={cx('w-14 shrink-0 text-right text-sm tabular', heavy ? 'text-warn' : 'text-faint')}>{fmt.n(c.total)}</span>
                </button>
              )
            })}
          </div>
        </section>
      </div>
    </div>
  )
}

const firstSentence = (d?: string) => (d ?? '').split(/(?<=\.)\s/)[0] || 'No description'
