# AGENTS.md

Shared instructions for coding agents (Codex, Gemini CLI, Claude Code).

## Setup

- Install deps with `npm ci`.
- Tests: `npm test`. Lint: `npm run lint`.

## Rules

- Never use `any` in TypeScript.
- Never `git push --force`, and never push directly to main.
- Never run `rm -rf` outside the `tmp/` folder.
- All new files in `src/` must start with `// SPDX-License-Identifier: MIT`.
- Make sure `npm run typecheck` passes before you open a pull request.
