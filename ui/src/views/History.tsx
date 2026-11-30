// Every eval run, as attempts: what changed since the one before on the same
// agent, and whether that helped. Written by whoever ran it (Claude in a
// terminal, the CLI, CI); this view only reads and follows the files.
import { useEffect, useState } from 'react'
import { useApp } from '../lib/state'
import { api, fmt } from '../lib/api'
import { cx } from '../components/ui'

interface AttemptRow {
  id: string
  at: string
  note?: string
  host: string
  source: 'cli' | 'ci' | 'ui'
  filter?: string
  passed: number
  total: number
  fixed: string[]
  broke: string[]
  changed: { skills: string[]; tools: string[] }
}

interface AttemptDetail {
  previous?: string
  changes: { skills: { id: string; before?: string; after?: string }[]; tools: { name: string; before?: string; after?: string }[] }
  tests: { slug: string; name: string; was: string | null; now: string; change: 'new' | 'same' | 'better' | 'worse' | 'fixed' | 'broke' }[]
  results: { slug: string; failures: { check: string; detail: string; runs: number }[] }[]
}

export function History() {
  const { ticks } = useApp()
  const [rows, setRows] = useState<AttemptRow[]>([])
  const [open, setOpen] = useState<string>()
  const [showAll, setShowAll] = useState(false)
  useEffect(() => void api.get<AttemptRow[]>('/api/attempts').then(setRows, () => {}), [ticks.results])
  if (!rows.length) return null
  const shown = showAll ? rows : rows.slice(0, 6)
  return (
    <section className="mt-12">
      <h2 className="text-sm font-medium text-faint">History</h2>
      <div className="mt-3 divide-y divide-line border-y border-line">
        {shown.map((a) => (
          <div key={a.id}>
            <button onClick={() => setOpen(open === a.id ? undefined : a.id)} className="flex w-full items-baseline gap-4 py-3 text-left">
              <span className={cx('w-10 shrink-0 text-sm tabular', a.passed === a.total ? 'text-good' : 'text-bad')}>
                {a.passed}/{a.total}
              </span>
              <span className="min-w-0 flex-1">
                <span className={cx('block truncate text-sm', a.note ? 'text-fg' : 'text-muted')}>{a.note ?? (a.filter ? `Ran ${a.filter}` : 'Ran all tests')}</span>
                <span className="mt-0.5 block text-xs text-faint">
                  {a.host} · {a.source === 'ci' ? 'CI' : a.source === 'ui' ? 'studio' : 'terminal'} · {fmt.ago(a.at)}
                  {(a.changed.skills.length > 0 || a.changed.tools.length > 0) && <> · changed {[...a.changed.skills.map((s) => s.replace(/\/SKILL\.md$/, '')), ...a.changed.tools].join(', ')}</>}
                </span>
              </span>
              <span className="shrink-0 text-xs">
                {a.fixed.length > 0 && <span className="text-good">fixed {a.fixed.length}</span>}
                {a.fixed.length > 0 && a.broke.length > 0 && <span className="text-faint"> · </span>}
                {a.broke.length > 0 && <span className="text-bad">broke {a.broke.length}</span>}
              </span>
            </button>
            {open === a.id && <Detail id={a.id} />}
          </div>
        ))}
      </div>
      {rows.length > 6 && (
        <button onClick={() => setShowAll((v) => !v)} className="mt-3 text-sm text-muted hover:text-fg">
          {showAll ? 'Show fewer' : `Show ${rows.length - 6} more`}
        </button>
      )}
    </section>
  )
}

function Detail({ id }: { id: string }) {
  const [d, setD] = useState<AttemptDetail>()
  useEffect(() => void api.get<AttemptDetail>(`/api/attempts/${id}`).then(setD, () => {}), [id])
  if (!d) return <div className="pb-4 text-sm text-faint">Loading…</div>
  const moved = d.tests.filter((t) => t.change !== 'same')
  return (
    <div className="space-y-5 pb-5 pl-14">
      {!d.previous && <p className="text-sm text-muted">The first attempt on this agent, so there's nothing to compare with.</p>}
      {(moved.length > 0 || d.previous) && (
        <div className="space-y-1">
          {d.tests.map((t) => {
            const failures = d.results.find((r) => r.slug === t.slug)?.failures ?? []
            return (
              <div key={t.slug} className="text-sm">
                <div className="flex items-baseline gap-3">
                  <span className="min-w-0 flex-1 truncate text-muted">{t.name}</span>
                  <span className="tabular text-xs text-faint">
                    {t.was ? `${t.was} → ` : ''}
                    {t.now}
                  </span>
                  <span className={cx('w-12 text-right text-xs', t.change === 'fixed' || t.change === 'better' ? 'text-good' : t.change === 'broke' || t.change === 'worse' ? 'text-bad' : 'text-faint')}>{t.change === 'same' ? '' : t.change}</span>
                </div>
                {failures[0] && <div className="truncate text-xs text-faint">{failures[0].check}: {failures[0].detail}</div>}
              </div>
            )
          })}
        </div>
      )}
      {d.changes.skills.map((c) => (
        <Change key={c.id} title={`Skill ${c.id.replace(/\/SKILL\.md$/, '')}`} before={c.before} after={c.after} />
      ))}
      {d.changes.tools.map((c) => (
        <Change key={c.name} title={`Tool ${c.name}`} before={c.before} after={c.after} mono />
      ))}
    </div>
  )
}

function Change({ title, before, after, mono }: { title: string; before?: string; after?: string; mono?: boolean }) {
  const lines = diffLines(before ?? '', after ?? '')
  return (
    <div>
      <div className="text-xs font-medium text-faint">
        {title}
        {before === undefined ? ' · added' : after === undefined ? ' · removed' : ''}
      </div>
      <pre className={cx('mt-1.5 max-h-72 overflow-auto rounded-lg bg-raised px-3 py-2 text-[12px] leading-relaxed whitespace-pre-wrap', mono && 'mono')}>
        {lines.map((l, i) => (
          <div key={i} className={l.kind === 'add' ? 'bg-good-soft text-fg' : l.kind === 'del' ? 'bg-bad-soft text-muted line-through decoration-bad/40' : 'text-faint'}>
            {l.text || ' '}
          </div>
        ))}
      </pre>
    </div>
  )
}

/** Line diff (LCS), with unchanged runs longer than 6 lines folded. */
function diffLines(a: string, b: string): { kind: 'same' | 'add' | 'del'; text: string }[] {
  const x = a.split('\n')
  const y = b.split('\n')
  const n = x.length
  const m = y.length
  const lcs = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i]![j] = x[i] === y[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
  const out: { kind: 'same' | 'add' | 'del'; text: string }[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (x[i] === y[j]) out.push({ kind: 'same', text: x[i++]! }), j++
    else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) out.push({ kind: 'del', text: x[i++]! })
    else out.push({ kind: 'add', text: y[j++]! })
  }
  while (i < n) out.push({ kind: 'del', text: x[i++]! })
  while (j < m) out.push({ kind: 'add', text: y[j++]! })
  // Fold long unchanged stretches, keeping 2 lines of context on each side.
  const folded: typeof out = []
  for (let k = 0; k < out.length; ) {
    if (out[k]!.kind !== 'same') {
      folded.push(out[k++]!)
      continue
    }
    let e = k
    while (e < out.length && out[e]!.kind === 'same') e++
    const run = out.slice(k, e)
    if (run.length > 6) folded.push(...run.slice(0, k === 0 ? 0 : 2), { kind: 'same', text: `… ${run.length - (k === 0 ? 2 : 4)} unchanged lines` }, ...run.slice(-2))
    else folded.push(...run)
    k = e
  }
  return folded
}
