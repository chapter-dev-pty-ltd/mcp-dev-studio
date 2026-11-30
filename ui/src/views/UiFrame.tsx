// Sandboxed preview of an MCP App / HTML UI resource returned by a tool.
// Scripts may run, but the frame gets an opaque origin (no allow-same-origin),
// so it can't touch the studio, its storage, or its API.
import { useState } from 'react'
import { cx } from '../components/ui'

export function UiFrame({ ui, className }: { ui: { uri: string; html: string }; className?: string }) {
  const [h, setH] = useState(260)
  return (
    <div className={cx('overflow-hidden rounded-lg border border-line-strong bg-white', className)}>
      <div className="flex h-6 items-center gap-2 border-b border-line bg-raised px-2 text-2xs text-faint">
        <span className="size-1.5 rounded-full bg-accent" />
        <span className="mono truncate">{ui.uri}</span>
        <span className="ml-auto">sandboxed</span>
        <button className="hover:text-fg" onClick={() => setH((x) => (x > 300 ? 260 : 520))}>⤢</button>
      </div>
      <iframe title={ui.uri} sandbox="allow-scripts" srcDoc={ui.html} className="block w-full" style={{ height: h }} />
    </div>
  )
}
