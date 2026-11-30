// LLM-as-judge: did the agent actually do what was asked?
// Runs on the bare API (a key) or through the host (src/hosts/claude-code.ts).

import type { Provider } from './providers.js'

export interface JudgeVerdict {
  pass: boolean
  score: number // 0..1
  reason: string
}

export const JUDGE_SCHEMA = {
  type: 'object',
  properties: {
    pass: { type: 'boolean', description: 'True only if the criteria are fully met' },
    score: { type: 'number', description: '0 to 1: how completely the criteria are met' },
    reason: { type: 'string', description: 'One or two sentences citing what the agent did or failed to do' },
  },
  required: ['pass', 'score', 'reason'],
  additionalProperties: false,
}

export const JUDGE_SYSTEM = 'You grade transcripts of an AI agent using tools. Judge only from the transcript: tool results are ground truth; the agent claiming success is not evidence. Be strict.'

export function judgePrompt(transcript: string, criteria: string) {
  return `<transcript>\n${transcript}\n</transcript>\n\n<criteria>\n${criteria}\n</criteria>\n\nDid the agent meet the criteria? Answer as JSON: {"pass": boolean, "score": number 0-1, "reason": string}.`
}

export function normalizeVerdict(v: Partial<JudgeVerdict>): JudgeVerdict {
  return { pass: !!v.pass, score: Math.max(0, Math.min(1, Number(v.score) || 0)), reason: String(v.reason ?? '') }
}

export async function judgeRun(provider: Provider, model: string, transcript: string, criteria: string): Promise<JudgeVerdict> {
  const v = await provider.json<JudgeVerdict>({ model, system: JUDGE_SYSTEM, prompt: judgePrompt(transcript, criteria), schema: JUDGE_SCHEMA })
  return normalizeVerdict(v)
}
