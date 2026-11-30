// Minimal, safe markdown for agent answers: paragraphs, headings, lists,
// fenced code, inline code, bold, italics. Builds React nodes; no raw HTML.
import type { ReactNode } from 'react'
import { cx } from './ui'

function inline(text: string, key = 0): ReactNode[] {
  const out: ReactNode[] = []
  const re = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\s][^*]*\*)/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index))
    const t = m[0]
    if (t.startsWith('`')) out.push(<code key={`${key}-${m.index}`} className="mono rounded bg-raised px-1 py-px text-[0.88em]">{t.slice(1, -1)}</code>)
    else if (t.startsWith('**')) out.push(<strong key={`${key}-${m.index}`} className="font-semibold">{t.slice(2, -2)}</strong>)
    else out.push(<em key={`${key}-${m.index}`}>{t.slice(1, -1)}</em>)
    last = m.index + t.length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

export function Markdown({ text, className }: { text: string; className?: string }) {
  const lines = text.replace(/\r/g, '').split('\n')
  const blocks: ReactNode[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (/^```/.test(line)) {
      const body: string[] = []
      i++
      while (i < lines.length && !/^```/.test(lines[i]!)) body.push(lines[i++]!)
      i++
      blocks.push(<pre key={i} className="mono overflow-x-auto rounded-lg bg-raised px-3 py-2 text-[12.5px] leading-relaxed">{body.join('\n')}</pre>)
      continue
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(line)
    if (h) {
      blocks.push(<div key={i} className={cx('font-semibold', h[1]!.length <= 2 && 'text-[1.05em]')}>{inline(h[2]!, i)}</div>)
      i++
      continue
    }
    if (/^\s*([-*•]|\d+[.)])\s+/.test(line)) {
      const ordered = /^\s*\d/.test(line)
      const items: string[] = []
      while (i < lines.length && /^\s*([-*•]|\d+[.)])\s+/.test(lines[i]!)) items.push(lines[i++]!.replace(/^\s*([-*•]|\d+[.)])\s+/, ''))
      const List = ordered ? 'ol' : 'ul'
      blocks.push(
        <List key={i} className={cx('space-y-1 pl-5', ordered ? 'list-decimal' : 'list-disc')}>
          {items.map((it, k) => <li key={k}>{inline(it, i * 100 + k)}</li>)}
        </List>,
      )
      continue
    }
    if (!line.trim()) {
      i++
      continue
    }
    const para: string[] = []
    while (i < lines.length && lines[i]!.trim() && !/^(```|#{1,4}\s|\s*([-*•]|\d+[.)])\s+)/.test(lines[i]!)) para.push(lines[i++]!)
    blocks.push(<p key={i}>{inline(para.join(' '), i)}</p>)
  }
  return <div className={cx('space-y-3', className)}>{blocks}</div>
}
