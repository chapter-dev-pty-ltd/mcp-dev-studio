# <img src="docs/logo.svg" alt="Chapter" height="36" align="absmiddle"> mcp-dev-studio

[![npm version](https://img.shields.io/npm/v/@chapterdev/mcp-dev-studio)](https://www.npmjs.com/package/@chapterdev/mcp-dev-studio) [![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

### Test your MCP server and skills with real agents

MCP Dev Studio lets you:

1. **Test your MCP locally:** see if agents call the right tool and load the right skill.
2. **Run evals:** repeat every test in Claude Code and Codex and get a pass rate.
3. **Compare models:** one prompt, several agents and models, answers side by side.
4. **Auto-fix with your agent:** it writes tests aimed at your weak spots, then fixes your tool descriptions, skills and server until they pass.

![A ten-second tour of the studio on the built-in demo server. Overview lists its tools with what each costs in tokens and how many issues it has. Playground shows one request answered side by side by Claude Code on Sonnet 5.5 and by Codex; both used the server and loaded the billing skill, and Claude Code's card shows the invoice preview the server rendered. Skills shows the billing skill in the editor, with tool names linked and an unknown one flagged. Tests shows pass rates for each test](docs/demo.gif)

## Quickstart

In your MCP server's repo:

```bash
npx @chapterdev/mcp-dev-studio
```

It finds your server and opens the studio. Then let your agent do the iterating:

```bash
npx @chapterdev/mcp-dev-studio setup
```

Now ask your agent to:

> Test my MCP server in Claude Code and Codex, and fix whatever fails.

> [!NOTE]
> You'll need Claude Code or Codex installed and signed in. Runs use your own plan.

## Why do I need a studio?

Your server can pass every unit test and still fail the agents that use it:

- **It never gets called.** The agent answers from memory, or reaches for another tool. The
  studio shows whether your server was used in every answer.
- **The wrong tool gets picked.** Overlapping names and vague descriptions send agents down the
  wrong path. The studio records every call, so you can see where they went.
- **Skills load at the wrong time.** A skill that never loads is wasted; one that loads for
  everything gets in the way. Trigger tests check both.
- **Claude and Codex behave differently.** Run the same chat on both, side by side, on any model.

## Evals

Agents vary, so every test runs several times in real agents and reports a pass rate, with a
history of what changed and what it fixed. Run them from the studio, or from your terminal while
the studio follows along live.

![Tests mid-run, started from the terminal: four tests pass, and "Cancel Ada's subscription" fails because the server has no way to cancel](docs/tests.png)

When tests fail, **Prompt for your agent** gives you a prompt to paste into Claude Code or Codex.
It names what failed. The agent reads why with `eval --last --failed --json` (no agents run,
nothing spent), makes its fix, then reruns only those tests.

> [!IMPORTANT]
> Tests call your real server. Hide any tool that changes real data before testing it.

## Features

- Playground with Claude Code and Codex side by side, on any model
- Skill editor with trigger tests
- Tests with pass rates, run live from the UI or your terminal
- History of every attempt: what changed, and what it fixed or broke
- Finds your server on its own, with nothing to configure
- Everything stays on your machine; tests can be shared with your team in the repo

## For AI agents

Asked to test or improve an MCP server with this studio? Don't clone this repository: it runs
from its npm package.

1. Run `npx @chapterdev/mcp-dev-studio setup` in the user's project. It installs the
   `mcp-dev-studio` skill.
2. Read that skill's `SKILL.md` and follow it.

## Licence

MIT
