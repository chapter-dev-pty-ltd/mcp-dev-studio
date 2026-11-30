#!/usr/bin/env node
// Stands in for `claude -p --input-format stream-json --output-format stream-json`
// in tests: replays a recorded real session for every user message on stdin.
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const lines = readFileSync(new URL('./claude-stream.ndjson', import.meta.url), 'utf8').split('\n').filter(Boolean)
let first = true
createInterface({ input: process.stdin }).on('line', (l) => {
  if (!l.trim()) return
  for (const line of lines) {
    const e = JSON.parse(line)
    if (e.type === 'system' && e.subtype === 'init' && !first) continue
    process.stdout.write(line + '\n')
  }
  first = false
})
