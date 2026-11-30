// App-wide state: connection + surface (live via SSE), analysis, navigation, toasts.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api, type AnalysisResponse, type AppState, type LiveRun, type StoreArea } from './api'

export type View = 'overview' | 'playground' | 'skills' | 'tests'
const VIEWS: View[] = ['overview', 'playground', 'skills', 'tests']

interface Toast {
  id: number
  text: string
  tone?: 'good' | 'bad' | 'info'
}

export interface Handoff {
  prompt?: string
  testDraft?: { prompts: string[]; skills: string[]; tools: string[]; tokens: number; turns: number }
}

interface Ctx {
  state?: AppState
  analysis?: AnalysisResponse
  view: View
  go: (v: View, opts?: { skill?: string }) => void
  skillId?: string
  refresh: () => Promise<void>
  reconnect: () => Promise<void>
  toast: (text: string, tone?: Toast['tone']) => void
  toasts: Toast[]
  surfaceVersion: number
  openTool?: string
  showTool: (tool?: string) => void
  settingsOpen: boolean
  setSettingsOpen: (v: boolean) => void
  handoff: Handoff | null
  setHandoff: (h: Handoff | null) => void
  /** Bumps when files in an area change on disk (by the UI, Claude in a terminal, or CI). Views reload on their area. */
  ticks: Partial<Record<StoreArea, number>>
  /** Test runs happening outside the UI. */
  live: LiveRun[]
}

const C = createContext<Ctx>(null as unknown as Ctx)
export const useApp = () => useContext(C)

function readHash(): { view: View; skill?: string } {
  const [v, ...rest] = location.hash.replace(/^#\/?/, '').split('/')
  const view = VIEWS.includes(v as View) ? (v as View) : 'overview'
  return { view, skill: view === 'skills' && rest.length ? decodeURIComponent(rest.join('/')) : undefined }
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AppState>()
  const [analysis, setAnalysis] = useState<AnalysisResponse>()
  const [route, setRoute] = useState(readHash)
  const [toasts, setToasts] = useState<Toast[]>([])
  const [surfaceVersion, setSurfaceVersion] = useState(0)
  const [openTool, setOpenTool] = useState<string>()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [handoff, setHandoff] = useState<Handoff | null>(null)
  const [ticks, setTicks] = useState<Partial<Record<StoreArea, number>>>({})
  const [live, setLive] = useState<LiveRun[]>([])
  const toastId = useRef(0)
  const lastTraffic = useRef(0)

  useEffect(() => {
    const on = () => setRoute(readHash())
    window.addEventListener('hashchange', on)
    return () => window.removeEventListener('hashchange', on)
  }, [])

  const go = useCallback((view: View, opts?: { skill?: string }) => {
    location.hash = `/${view}${opts?.skill ? '/' + encodeURIComponent(opts.skill) : ''}`
    setOpenTool(undefined)
  }, [])

  const toast = useCallback((text: string, tone?: Toast['tone']) => {
    const id = ++toastId.current
    setToasts((t) => [...t, { id, text, tone }])
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 3800)
  }, [])

  const refresh = useCallback(async () => {
    const [s, a] = await Promise.all([api.get<AppState>('/api/state'), api.get<AnalysisResponse>('/api/analysis')])
    setState(s)
    setAnalysis(a.connected ? a : undefined)
    setSurfaceVersion((v) => v + 1)
  }, [])

  const reconnect = useCallback(async () => {
    toast('Reconnecting…', 'info')
    await api.post('/api/reconnect')
    await refresh()
  }, [refresh, toast])

  useEffect(() => {
    void refresh()
    const loadLive = () => api.get<LiveRun[]>('/api/live').then(setLive, () => {})
    void loadLive()
    const es = new EventSource('/api/events')
    es.addEventListener('store', (e) => {
      const { areas } = JSON.parse((e as MessageEvent).data) as { areas: StoreArea[] }
      setTicks((t) => Object.fromEntries([...Object.entries(t), ...areas.map((a) => [a, (t[a] ?? 0) + 1])]))
      if (areas.includes('live')) void loadLive()
      // Things the analysis and state are built from. Recorded calls arrive constantly; refresh for them at most every 5s.
      const heavy = areas.some((a) => a === 'overrides' || a === 'skills' || a === 'settings' || a === 'server')
      if (heavy || (areas.includes('traffic') && Date.now() - lastTraffic.current > 5000)) {
        lastTraffic.current = Date.now()
        void refresh()
      }
    })
    es.addEventListener('state', (e) => {
      const connection = JSON.parse((e as MessageEvent).data)
      setState((s) => (s ? { ...s, connection } : s))
      if (connection.status === 'connected') void refresh()
    })
    es.addEventListener('surface', (e) => {
      const { diff } = JSON.parse((e as MessageEvent).data) as { diff?: { added: string[]; removed: string[]; changed: string[] } }
      if (diff) {
        const parts = [diff.added.length && `${diff.added.length} added`, diff.removed.length && `${diff.removed.length} removed`, diff.changed.length && `${diff.changed.length} changed`].filter(Boolean)
        toast(`Server updated${parts.length ? ' — ' + parts.join(', ') : ''}`, 'info')
      }
      void refresh()
    })
    return () => es.close()
  }, [refresh, toast])

  const showTool = useCallback((tool?: string) => setOpenTool(tool), [])

  const value = useMemo(
    () => ({ state, analysis, view: route.view, skillId: route.skill, go, refresh, reconnect, toast, toasts, surfaceVersion, openTool, showTool, settingsOpen, setSettingsOpen, handoff, setHandoff, ticks, live }),
    [state, analysis, route, go, refresh, reconnect, toast, toasts, surfaceVersion, openTool, showTool, settingsOpen, handoff, ticks, live],
  )
  return <C.Provider value={value}>{children}</C.Provider>
}
