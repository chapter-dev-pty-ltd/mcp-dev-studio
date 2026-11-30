// Rough token count for text, with no dependencies.
export function estimateTokens(text: string, kind: 'prose' | 'json' = 'prose'): number {
  if (!text) return 0
  return Math.ceil(text.length / (kind === 'json' ? 2.9 : 3.6))
}
