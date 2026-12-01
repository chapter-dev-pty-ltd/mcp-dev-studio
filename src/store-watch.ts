// Watch the studio's files so the UI reflects whatever changed them: the UI
// itself, Claude in a terminal (editing a SKILL.md, running `mcp-dev-studio eval`),
// or results pulled from CI. Disk is the source of truth; the UI follows it.

import { mkdirSync, watch, type FSWatcher } from 'node:fs'
import { relative, sep } from 'node:path'

/** What changed, in the UI's terms. */
export type StoreArea = 'tests' | 'results' | 'runs' | 'live' | 'skills' | 'overrides' | 'settings' | 'server' | 'traffic'

export function areaOf(rel: string): StoreArea | undefined {
  const [top, next] = rel.split(sep)
  if (!top) return undefined
  if (top === 'journeys') return 'tests'
  if (top === 'evals') return next === 'tests' || /\.json$/.test(next ?? '') ? 'results' : undefined
  if (top === 'runs') return 'runs'
  if (top === 'live') return 'live'
  if (top === 'traffic' || top === 'samples.json') return 'traffic'
  if (top === 'overrides.json') return 'overrides'
  if (top === 'settings.json') return 'settings'
  if (top === 'server.json') return 'server'
  return undefined
}

/**
 * Calls `onChange` with the areas that changed, at most every `debounceMs`.
 * The skills folder may live outside the store (a repo's own skills/), so it's watched separately.
 */
export function watchStore(storeRoot: string, skillsDir: string, onChange: (areas: StoreArea[]) => void, testsDir?: string, debounceMs = 200) {
  const pending = new Set<StoreArea>()
  let timer: NodeJS.Timeout | undefined
  const flush = () => {
    timer = undefined
    const areas = [...pending]
    pending.clear()
    if (areas.length) onChange(areas)
  }
  const note = (area: StoreArea | undefined) => {
    if (!area) return
    pending.add(area)
    timer ??= setTimeout(flush, debounceMs)
  }
  const watchers: FSWatcher[] = []
  const add = (dir: string, map: (file: string) => StoreArea | undefined) => {
    try {
      const w = watch(dir, { recursive: true }, (_e, file) => file && note(map(String(file))))
      // Out of watch handles (some sandboxes): stop following this folder rather than crash.
      w.on('error', () => w.close())
      watchers.push(w)
    } catch {
      /* folder missing or unwatchable: the UI still works, it just won't auto-refresh */
    }
  }
  add(storeRoot, (file) => (relative(skillsDir, `${storeRoot}${sep}${file}`).startsWith('..') ? areaOf(file) : 'skills'))
  if (relative(storeRoot, skillsDir).startsWith('..')) add(skillsDir, (file) => (/\.md$/i.test(file) ? 'skills' : undefined))
  // Shared tests live in the repo, outside the store.
  if (testsDir && relative(storeRoot, testsDir).startsWith('..')) {
    try {
      mkdirSync(testsDir, { recursive: true })
    } catch {
      /* can't create it: nothing to watch */
    }
    add(testsDir, (file) => (file.endsWith('.json') ? 'tests' : undefined))
  }
  return () => {
    clearTimeout(timer)
    watchers.forEach((w) => w.close())
  }
}
