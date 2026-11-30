// SKILL.md editor where tool names are live links into the MCP server.
//
//   `find_customer`  renders as a link chip (backticks hidden unless the caret is inside)
//   hover            shows the tool's description, with an Open button
//   ⌘/Ctrl-click     opens the tool
//   type `           autocompletes tool names from the connected server
//   unknown names    get a squiggle + "did you mean" from the server-side linter

import { useEffect, useRef } from 'react'
import { EditorState, Compartment, RangeSetBuilder, type Extension } from '@codemirror/state'
import { EditorView, ViewPlugin, Decoration, hoverTooltip, keymap, placeholder, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { markdown } from '@codemirror/lang-markdown'
import { syntaxHighlighting, HighlightStyle } from '@codemirror/language'
import { autocompletion, completionKeymap, type CompletionContext } from '@codemirror/autocomplete'
import { linter, type Diagnostic } from '@codemirror/lint'
import { tags } from '@lezer/highlight'
import type { SkillLint, ToolInfo } from '../lib/api'

const REF = /`([A-Za-z][\w.-]*)`|\b([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\b/g

function toolLinks(tools: Map<string, ToolInfo>) {
  const build = (view: EditorView): DecorationSet => {
    const b = new RangeSetBuilder<Decoration>()
    const head = view.state.selection.main.head
    const doc = view.state.doc
    // Frontmatter block (--- … ---) is dimmed.
    let fmEnd = -1
    if (doc.lines > 1 && doc.line(1).text === '---') for (let i = 2; i <= Math.min(doc.lines, 40); i++) if (doc.line(i).text === '---') { fmEnd = doc.line(i).to; break }
    for (const { from, to } of view.visibleRanges) {
      for (let pos = from; pos <= to; ) {
        const line = doc.lineAt(pos)
        if (line.to <= fmEnd) b.add(line.from, line.from, Decoration.line({ class: 'cm-md-frontmatter' }))
        else
          for (const m of line.text.matchAll(REF)) {
            const name = m[1] ?? m[2]!
            const start = line.from + m.index!
            const end = start + m[0].length
            const ticked = !!m[1]
            const known = tools.has(name)
            if (!known && !(ticked && name.includes('_'))) continue
            const cls = known ? 'cm-tool' : 'cm-tool-missing'
            const caretInside = head >= start && head <= end
            if (ticked && known && !caretInside) {
              b.add(start, start + 1, Decoration.replace({}))
              b.add(start + 1, end - 1, Decoration.mark({ class: cls, attributes: { 'data-tool': name } }))
              b.add(end - 1, end, Decoration.replace({}))
            } else b.add(ticked ? start + 1 : start, ticked ? end - 1 : end, Decoration.mark({ class: cls, attributes: known ? { 'data-tool': name } : {} }))
          }
        pos = line.to + 1
      }
    }
    return b.finish()
  }
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet
      constructor(view: EditorView) {
        this.decorations = build(view)
      }
      update(u: ViewUpdate) {
        if (u.docChanged || u.viewportChanged || u.selectionSet) this.decorations = build(u.view)
      }
    },
    { decorations: (v) => v.decorations },
  )
}

function toolAt(view: EditorView, pos: number, tools: Map<string, ToolInfo>) {
  const line = view.state.doc.lineAt(pos)
  for (const m of line.text.matchAll(REF)) {
    const name = m[1] ?? m[2]!
    const start = line.from + m.index!
    if (pos >= start && pos <= start + m[0].length && tools.has(name)) return { name, start, end: start + m[0].length }
  }
  return null
}

// Theme via EditorView.theme so it wins over CodeMirror's base styles.
const theme = EditorView.theme({
  '&': { height: '100%', backgroundColor: 'transparent', color: 'var(--fg)', fontSize: '14.5px' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--font-sans)', lineHeight: '1.75', padding: '32px 0 160px' },
  '.cm-content': { maxWidth: '680px', margin: '0 auto', padding: '0 32px', caretColor: 'var(--accent)' },
  '.cm-line': { padding: '0' },
  '.cm-md-frontmatter': { color: 'var(--faint)', fontFamily: 'var(--font-mono)', fontSize: '12.5px', lineHeight: '1.6' },
  '.cm-md-frontmatter *': { fontWeight: '400', fontSize: '12.5px', color: 'var(--faint)' },
  '.cm-cursor': { borderLeftColor: 'var(--accent)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': { backgroundColor: 'var(--accent-soft)' },
})

const highlight = HighlightStyle.define([
  { tag: tags.heading1, fontWeight: '650', fontSize: '1.35em' },
  { tag: tags.heading2, fontWeight: '600', fontSize: '1.15em' },
  { tag: [tags.heading3, tags.heading4], fontWeight: '600' },
  { tag: tags.strong, fontWeight: '600' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.monospace, fontFamily: 'var(--font-mono)', fontSize: '0.9em' },
  { tag: [tags.processingInstruction, tags.meta], color: 'var(--faint)' },
  { tag: tags.link, color: 'var(--accent)' },
])

export interface EditorProps {
  value: string
  onChange: (v: string) => void
  tools: ToolInfo[]
  onOpenTool: (name: string) => void
  onSave?: () => void
  lint: (content: string) => Promise<SkillLint[]>
  onLint?: (issues: SkillLint[]) => void
}

export function SkillEditor(props: EditorProps) {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | undefined>(undefined)
  const p = useRef(props)
  p.current = props
  const toolsRef = useRef(new Map<string, ToolInfo>())
  const compartment = useRef(new Compartment())

  useEffect(() => {
    toolsRef.current = new Map(props.tools.map((t) => [t.name, t]))
    view.current?.dispatch({ effects: compartment.current.reconfigure(toolLinks(toolsRef.current)) })
  }, [props.tools])

  useEffect(() => {
    const complete = (ctx: CompletionContext) => {
      const m = ctx.matchBefore(/`[\w.-]*$/) ?? (ctx.explicit ? ctx.matchBefore(/[\w.-]*$/) : null)
      if (!m) return null
      const ticked = m.text.startsWith('`')
      const after = ctx.state.sliceDoc(ctx.pos, ctx.pos + 1)
      return {
        from: ticked ? m.from + 1 : m.from,
        options: [...toolsRef.current.values()].map((t) => ({
          label: t.name,
          detail: (t.description ?? '').split(/(?<=\.)\s/)[0]!.slice(0, 64),
          type: 'function',
          apply: ticked && after !== '`' ? `${t.name}\`` : t.name,
        })),
        validFor: /^[\w.-]*$/,
      }
    }
    const lintSource = async (v: EditorView): Promise<Diagnostic[]> => {
      const issues = await p.current.lint(v.state.doc.toString())
      p.current.onLint?.(issues)
      const doc = v.state.doc
      return issues.map((i) => {
        let from = 0, to = Math.min(doc.length, doc.line(1).to)
        if (i.line && i.line <= doc.lines) {
          const line = doc.line(i.line)
          const name = /`([^`]+)`/.exec(i.message)?.[1]
          const idx = name ? line.text.indexOf(name) : -1
          ;[from, to] = idx >= 0 ? [line.from + idx, line.from + idx + name!.length] : [line.from, line.to]
        }
        return { from, to, severity: i.severity === 'info' ? 'info' : i.severity === 'warn' ? 'warning' : 'error', message: i.fix ? `${i.message}. ${i.fix}` : i.message }
      })
    }
    const extensions: Extension[] = [
      history(),
      keymap.of([{ key: 'Mod-s', preventDefault: true, run: () => (p.current.onSave?.(), true) }, ...completionKeymap, ...defaultKeymap, ...historyKeymap]),
      markdown(),
      syntaxHighlighting(highlight),
      theme,
      EditorView.lineWrapping,
      placeholder('Write a playbook for the agent. Type ` to link a tool.'),
      compartment.current.of(toolLinks(toolsRef.current)),
      autocompletion({ override: [complete], icons: false }),
      linter(lintSource, { delay: 300 }),
      hoverTooltip((v, pos) => {
        const hit = toolAt(v, pos, toolsRef.current)
        if (!hit) return null
        const t = toolsRef.current.get(hit.name)!
        return {
          pos: hit.start,
          end: hit.end,
          above: true,
          create: () => {
            const dom = document.createElement('div')
            dom.className = 'w-80 p-3 text-sm'
            const name = document.createElement('div')
            name.className = 'mono font-medium text-fg'
            name.textContent = t.name
            const desc = document.createElement('div')
            desc.className = 'mt-1 text-muted leading-relaxed line-clamp-4'
            desc.textContent = t.description || 'No description'
            const open = document.createElement('button')
            open.className = 'mt-2 text-xs text-accent hover:underline'
            open.textContent = 'Open tool →'
            open.onclick = () => p.current.onOpenTool(t.name)
            dom.append(name, desc, open)
            return { dom }
          },
        }
      }, { hoverTime: 250 }),
      EditorView.domEventHandlers({
        mousedown: (e, v) => {
          if (!(e.metaKey || e.ctrlKey)) return false
          const pos = v.posAtCoords({ x: e.clientX, y: e.clientY })
          const hit = pos !== null ? toolAt(v, pos, toolsRef.current) : null
          if (!hit) return false
          e.preventDefault()
          p.current.onOpenTool(hit.name)
          return true
        },
      }),
      EditorView.updateListener.of((u) => u.docChanged && p.current.onChange(u.state.doc.toString())),
    ]
    view.current = new EditorView({ parent: host.current!, state: EditorState.create({ doc: props.value, extensions }) })
    return () => view.current?.destroy()
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // External document swaps (switching skills, generated drafts).
  useEffect(() => {
    const v = view.current
    if (v && v.state.doc.toString() !== props.value) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: props.value }, selection: { anchor: 0 } })
  }, [props.value])

  return <div ref={host} className="h-full" />
}
