// The models each agent can run, for the Playground's picker.
//
// Codex: the list Codex itself caches for your account (~/.codex/models_cache.json),
// so it's current and only shows what you can use. Claude Code: the current
// Claude lineup (Claude Code takes these ids with --model).

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface ModelOption {
  /** What the agent's --model takes. '' = the agent's own default. */
  id: string
  name: string
  note?: string
  latest?: boolean
}

const CLAUDE: ModelOption[] = [
  { id: 'claude-fable-5-2', name: 'Fable 5.2', latest: true },
  { id: 'claude-opus-5-5', name: 'Opus 5.5', latest: true },
  { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5', latest: true },
  { id: 'claude-haiku-5-5', name: 'Haiku 5.5', note: 'Fastest', latest: true },
]

function codexHome() {
  return process.env.CODEX_HOME || join(homedir(), '.codex')
}

/** Codex's configured default model, from config.toml (just the top-level `model = "…"`). */
function codexDefault() {
  try {
    const toml = readFileSync(join(codexHome(), 'config.toml'), 'utf8')
    return /^model\s*=\s*"([^"]+)"/m.exec(toml)?.[1]
  } catch {
    return undefined
  }
}

function codexModels(): ModelOption[] {
  try {
    const cache = JSON.parse(readFileSync(join(codexHome(), 'models_cache.json'), 'utf8')) as { models?: { slug: string; display_name?: string; description?: string; visibility?: string; priority?: number }[] }
    const listed = (cache.models ?? []).filter((m) => m.visibility === 'list').sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
    // Codex orders them newest-and-best first; descriptions say which are previous generations.
    return listed.map((m, i) => ({
      id: m.slug,
      name: m.display_name ?? m.slug,
      ...(m.description ? { note: m.description.replace(/\.$/, '') } : {}),
      ...(i === 0 || (!/previous|legacy/i.test(m.description ?? '') && i < 3) ? { latest: true } : {}),
    }))
  } catch {
    return []
  }
}

export function modelOptions(settings: { hostModel: string; codexModel: string }) {
  const cxDefault = settings.codexModel || codexDefault()
  return {
    'claude-code': [{ id: '', name: 'Default', note: settings.hostModel ? `Your setting: ${settings.hostModel}` : 'Your Claude Code default' }, ...CLAUDE],
    codex: [{ id: '', name: 'Default', note: cxDefault ? `Your setting: ${cxDefault}` : 'Your Codex default' }, ...codexModels()],
  }
}
