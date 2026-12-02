// The skill that teaches a coding agent (Claude Code, Codex) to iterate on an
// MCP server and its skills with mcp-dev-studio, while a person watches in the UI.
// `mcp-dev-studio setup` writes it into the project, stamped with the version that wrote it,
// so `eval` can tell people (and their agents) when an upgrade brought a newer one.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const SKILL_DIRS = ['.claude/skills/mcp-dev-studio', '.agents/skills/mcp-dev-studio']

export function loopSkill(p: { store: string; skills: string; tests: string; server: string; version?: string }) {
  return `---
name: mcp-dev-studio
description: Test, debug or improve how agents use an MCP server and its SKILL.md files with mcp-dev-studio, which runs prompts and saved tests in real Claude Code and Codex. Use when asked to try the server in an agent, write or run tests for it, find out why a tool or skill is or isn't used, compare models, or tune tool descriptions and skills.
---
${p.version ? `\n<!-- Written by mcp-dev-studio ${p.version}. Update with: npx @chapterdev/mcp-dev-studio setup -->\n` : ''}
# Working with mcp-dev-studio

mcp-dev-studio runs prompts and saved tests against ${p.server} in real Claude Code and Codex, several times each, and records every run. The person may have the studio open (\`npx @chapterdev/mcp-dev-studio\`), which shows runs live and the history of attempts.

## Follow their lead

People use this in different ways: a quick look at one tool, one test for a bug they just hit, running the tests they already have, comparing models, or a full pass over the server and its skills. Do what they asked, at the scope they asked for. If it's unclear what they want, ask; don't fill the gap with a plan of your own. Tell them what you find and what you change, and check in before going well beyond the request.

Two firm lines, whatever the request:
- Never test against a production server, and never read, reuse or forge credentials to reach one (secrets from the environment, keychains, cloud projects). If production is the only server you can reach, ask them to start a local one.
- Tests call the real server. Before running tests that will call tools which change data (create, send, delete, spend), tell them which ones and wait for their OK, unless they've already said that's fine. To leave a tool out, hide it: \`{ "tool_name": { "hidden": true } }\` in \`${p.store}/overrides.json\`.

## What you can do

All commands are \`npx @chapterdev/mcp-dev-studio <command>\`:

- \`open\`: opens the studio UI for this folder (starting it if needed) and returns, so the person can watch.
- \`check --json\`: no agent runs, no cost. Lists the server's tools, the project's skills, static problems in each, and which skills no test covers.
- \`eval --json\`: runs the saved tests in a real agent and prints pass rates.
  - \`--host claude-code\` or \`--host codex\`, comma-separated for both. Default to the agent you're running in unless they ask for others.
  - \`--journey <part of a slug or name>\`: one test.
  - \`--failed\`: only what failed last time.
  - \`--trials <n>\`: runs per test (default 3).
  - \`--note "<what changed>"\`: labels the attempt in the studio's history.
  - In the JSON, failing tests have \`failures\` and \`failedRuns\` (each failed run's tool calls with arguments and results, and what the agent said). \`transcripts\` has the full runs, and \`sinceLastAttempt\` says what was fixed or broke.
- \`eval --last --json\`: the last results, read from disk: no agents run, no cost. Each test in the same shape as \`eval --json\`, with \`--failed\` for only what's failing. Handy when someone hands you failing tests (the studio's "Prompt for your agent" does): you see why before deciding what to change.
- Change what agents see, or what the server does:
  - A skill's \`description\` (frontmatter) is what agents choose it by, and its body is what they follow. Skills are in \`${p.skills}/\`.
  - A tool's description can change in the server's source (the studio restarts it on file changes), or in \`${p.store}/overrides.json\` (\`{ "tool_name": { "description": "..." } }\`), which only affects tests.
  - The server's behaviour, when the transcripts point there: results agents can't read (codes, cents, timestamps), a field they keep fetching one item at a time, an error that hides the real problem, a write that reports success when nothing changed. Say what you changed, since it changes what the server does for every client.
  - If you change a test, say so. Tests are the person's intent, so don't weaken one just to make it pass.

## Tests

Tests are JSON files in \`${p.tests}/\`:

\`\`\`json
{
  "slug": "plain-lookup-skips-playbook",
  "name": "A plain lookup doesn't load the playbook",
  "prompts": ["List our projects."],
  "skills": ["*"],
  "assertions": {
    "expectTools": ["list_projects"],
    "forbidSkills": ["playbook"],
    "maxTurns": 6
  },
  "createdAt": "2026-01-01T00:00:00.000Z"
}
\`\`\`

\`prompts\` is the conversation, one user message each. Assertions, all optional:
- \`usesServer\` (default true): must call at least one of the server's tools.
- \`expectTools\` / \`forbidTools\`: tool names that must or mustn't be called.
- \`expectSkills\` / \`forbidSkills\`: skill names that must or mustn't load.
- \`maxTurns\`, \`maxToolCalls\`, \`maxTokens\`: limits.
- \`judge\`: plain-language success criteria, graded by a model from the transcript.
- \`minPasses\`: how many runs must pass (default: all).

## If you're iterating

Things that tend to help, not steps to follow:

- **Tests that can fail find more.** Happy-path tests usually pass, and a suite that passes on its first run hasn't found anything yet. These tend to expose weak spots:
  - Ask the way a person would, not the way the schema wants (a name where a parameter takes an id).
  - Prompts that need what a description leaves out (allowed values, formats).
  - A prompt only one of two overlapping tools should handle, with \`forbidTools\` for the other.
  - Should-load (\`expectSkills\`) and shouldn't-load (\`forbidSkills\`) prompts for a skill.
- **Strict checks catch workarounds.** Capable agents recover from a bad call with extra lookups. \`maxToolCalls\`, or a \`judge\` that requires no failed calls, shows the flaw anyway.
- **Results are rates.** \`--trials 1\` is cheap for exploring; confirm with more before calling something fixed. Every run is real agent time.
- **One change per attempt**, with a \`--note\`, keeps the history readable and shows what helped. After fixing failures, a full run catches regressions. Undo changes that made things worse.
- If it isn't converging, stop and tell them what you tried and what each attempt showed.
`
}

/** Installed copies of the loop skill written by an older version (or before versions were stamped). */
export function outdatedSkills(project: string, version: string): string[] {
  const older = (a: string, b: string) => {
    const [x, y] = [a, b].map((v) => v.split(/[.-]/).slice(0, 3).map(Number))
    for (let i = 0; i < 3; i++) if (x![i] !== y![i]) return (x![i] ?? 0) < (y![i] ?? 0)
    return false
  }
  return SKILL_DIRS.map((d) => join(d, 'SKILL.md')).filter((f) => {
    const path = join(project, f)
    if (!existsSync(path)) return false
    const stamp = /Written by mcp-dev-studio (\d+\.\d+\.\d+)/.exec(readFileSync(path, 'utf8'))?.[1]
    return !stamp || older(stamp, version)
  })
}
