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
description: Improve an MCP server's tool descriptions or its SKILL.md files by testing them in real agents (Claude Code, Codex) with mcp-dev-studio, then changing one thing at a time until the tests pass. Use when asked to fix, tune or test how agents use this MCP server or its skills, or why a skill does or doesn't load.
---
${p.version ? `\n<!-- Written by mcp-dev-studio ${p.version}. Update with: npx @chapterdev/mcp-dev-studio setup -->\n` : ''}
# Iterating with mcp-dev-studio

mcp-dev-studio runs saved tests against ${p.server} in real Claude Code and Codex, several times each, and records every run as an attempt. The person you're working with may have the studio open (\`npx @chapterdev/mcp-dev-studio\`); it shows each run live and the history of attempts, so leave notes that read well there.

## Start by understanding what they want

This skill can test and tune a whole server, but that's rarely the job. Begin as a collaborator, not a machine working through a checklist — ask what they're trying to do, then confirm a few things, and wait for the answers:

- **What are you trying to do?** A specific tool or skill that's misbehaving, a new one to check before it ships, a case that went wrong, or a general once-over? Scope the work to that. One flaky tool isn't a reason to rewrite every description.
- **Which server?** Test a **local or development** server. Never point tests at a production URL, and never read, reuse, or forge credentials to reach one (no secrets from the environment, keychains, or a cloud project). If the only server you can reach is production, stop and ask them to start a local one.
- **Read-only, or may tests change data?** By default, hide every tool that spends money, sends messages, or creates, changes, or deletes data (set \`hidden\` in the overrides), and tell them which you hid. Test a write tool only once they confirm the target is safe to change.
- **Watch it live?** Offer to open the studio so they can follow along: \`npx @chapterdev/mcp-dev-studio open\`. It opens the UI for this folder (starting it if needed) and returns, so you can keep working.

Keep it a conversation: say what you find, and check in before big or broad changes rather than reworking everything at once.

## Write tests that can fail

The loop only finds what the tests probe, and happy-path tests usually pass. \`npx @chapterdev/mcp-dev-studio check --json\` can help here: it runs no agents and costs nothing, and lists the server's tools, the project's skills, what looks weak in each, and which skills no test covers (the same findings the studio's UI shows). For the tools and skills behind what they asked about, read the descriptions and parameters, list the weak spots, and write at least one test aimed at each. Note weak spots outside that scope, but raise them rather than fixing everything unasked.

- **Vague or missing parameter descriptions**: ask the way a person would, not the way the schema wants. If a parameter takes an id but doesn't say so, ask to act on the item by its name.
- **Bare tool descriptions**: a prompt that needs what the description leaves out, like allowed values or formats.
- **Overlapping tools**: a prompt only one of them should handle, with \`forbidTools\` for the other.
- **Over-broad or vague skill descriptions**: a should-load test (\`expectSkills\`) and a shouldn't-load test (\`forbidSkills\`) on a nearby but unrelated prompt.

Make the checks strict enough to catch the agent working around the flaw. A capable agent recovers from a failed call with extra lookups and still gets there, so set \`maxToolCalls\` to what a clear description would need, or have \`judge\` require no failed tool calls.

Test in the agent you're running in — you're Claude Code or Codex, so use that one (\`--host claude-code\` or \`--host codex\`). Don't ask which; the person can ask you to compare others.

## The loop

1. **Baseline.** \`npx @chapterdev/mcp-dev-studio eval --json --host <the agent you're in> --note "baseline"\` (add other agents only if they ask)
2. **Read why it failed.** In the JSON, each failing test has \`failures\` (check, detail, how many runs) and \`failedRuns\`: for up to two failed runs, every tool call with its arguments and result or error, and what the agent said. Read those before guessing. If they're not enough, the full run is in \`transcripts\` (\`events\`).
3. **Change one thing** that explains the failure (see "What to change").
4. **Rerun what failed**, saying what you changed: \`npx @chapterdev/mcp-dev-studio eval --json --failed --host <same hosts> --note "<the change, in a few words>"\`. \`sinceLastAttempt.tests\` says which tests were fixed or broke.
5. **Check for regressions** with a full run once the failures pass. A change that fixes one test and breaks another isn't done.
6. **Keep or revert.** If an attempt made things worse, undo the change before trying the next idea.
7. **Stop** when everything passes, or after about five attempts without progress. Then say what you changed, what each attempt showed, and what's still failing.

A suite that passes on its first run hasn't found anything yet. Before calling it done, check the transcripts for workarounds (failed calls, extra lookups, guessed values), add harder tests for the weak spots you listed, and run again. If a weak spot still won't fail, say so rather than leaving it out.

Agents vary, so results are rates. Explore with \`--trials 1\` and confirm with the default (3) before calling something fixed. Every run is real agent time; rerun only what you need.

## What to change

- **A skill doesn't load, or loads when it shouldn't**: its \`description\` in the frontmatter is what agents choose by. Make it say when to use the skill and when not to. Skills are in \`${p.skills}/\`.
- **The agent picks the wrong tool, or misuses one**: the tool's description. Either edit it in the server's source (the studio restarts the server when files change), or try it first in \`${p.store}/overrides.json\` (\`{ "tool_name": { "description": "..." } }\`), which only changes what agents see in tests.
- **The skill says the wrong thing**: its body. Name tools in backticks exactly as the server names them.
- **The test is wrong**: change it, but say so. Never weaken a test just to make it pass; tests are the intent.

## Tests

Tests are JSON files in \`${p.tests}/\`. Add one for each weak spot (see above), and when the person describes behaviour no test covers:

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

Run one test with \`--journey <part of its slug or name>\`.

## Careful

Tests call the real server. If a tool changes real data (creates, sends, deletes), hide it in \`${p.store}/overrides.json\` with \`{ "tool_name": { "hidden": true } }\` unless the test is about that tool, and say so before running.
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
