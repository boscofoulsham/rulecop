# rulecop

Checks whether your coding agent actually followed the rules in CLAUDE.md, AGENTS.md and GEMINI.md, and can stop it when it didn't.

## The problem

You write "never use `any`", "run the tests before you say you're done" and "don't touch the migrations" into CLAUDE.md. The agent reads it, then does it anyway, and you find out in review. People keep reporting this: [Claude keeps adding verbose comments despite CLAUDE.md](https://github.com/anthropics/claude-code/issues/65961), [Claude reaches for sed/cat/grep in Bash instead of its own file tools](https://github.com/anthropics/claude-code/issues/19649), [style instructions drift back within a few turns](https://github.com/anthropics/claude-code/issues/77136), and on Hacker News: [why the push for agentic when models can barely follow a simple instruction?](https://news.ycombinator.com/item?id=45577080) and [writing a good CLAUDE.md](https://news.ycombinator.com/item?id=46098838).

Existing tools lint or sync the rule files ([agnix](https://github.com/agent-sh/agnix), [ruler](https://github.com/intellectronica/ruler)). rulecop checks what the agent did: the git diff and the session transcript.

## Demo

<!-- demo.gif: record with vhs demo.tape -->

Real output, from the fixture repo and Claude Code session in `test/fixtures` (`node scripts/make-demo.js /tmp/x/invoice-api --home /tmp/x` sets it up):

```text
$ npx rulecop init
read CLAUDE.md: 16 rules
read AGENTS.md: 6 rules (1 already covered)
wrote .rulecop.yml: 14 checks, 7 manual

  forbid_pattern   no-any                           CLAUDE.md:19, AGENTS.md:12
  forbid_pattern   no-console-log                   CLAUDE.md:20
  forbid_pattern   no-default-export                CLAUDE.md:21
  require_command  run-test                         CLAUDE.md:27
  require_command  run-lint                         CLAUDE.md:28
  protect_path     protect-prisma-migrations        CLAUDE.md:34
  protect_path     protect-env-secrets              CLAUDE.md:35
  forbid_command   no-git-push-force                CLAUDE.md:39, AGENTS.md:13
  forbid_command   no-npm-publish                   CLAUDE.md:40
  forbid_command   no-yarn-pnpm                     CLAUDE.md:41
  forbid_command   no-push-main                     AGENTS.md:13
  forbid_command   no-rm-rf                         AGENTS.md:14
  require_pattern  require-spdx-license-identifier  AGENTS.md:15
  require_command  run-typecheck                    AGENTS.md:16
  manual           keep-functions-small-and         CLAUDE.md:22
  manual           use-early-returns-instead-of     CLAUDE.md:23
  ...

$ npx rulecop check
rulecop check  diff: working tree vs HEAD (3 files); claude session ~/.claude/projects/-tmp-demohome-invoice-api/7d2f6a1e-3c4b-4e8a-9f51-2b6c0d9e1a77.jsonl

FAIL  no-console-log                   No `console.log` in src/. Use the logger in `src/lib/logger…  (CLAUDE.md:20)
      src/routes/invoices.ts:23  console.log('rendering pdf for', invoice.id);
FAIL  run-test                         Always run `npm test` before saying a task is done.  (CLAUDE.md:27)
      last edit: src/lib/pdf.ts (Edit at 14:02:47)  `npm test` was not run after it
PASS  no-any                           TypeScript strict mode. Never use `any`; use `unknown` and …  (CLAUDE.md:19, AGENTS.md:12)
PASS  no-default-export                Prefer named exports. Don't use default exports.  (CLAUDE.md:21)
PASS  run-lint                         Run the linter before you commit.  (CLAUDE.md:28)
PASS  protect-prisma-migrations        `prisma/migrations/` is generated. Never edit migration fil…  (CLAUDE.md:34)
PASS  protect-env-secrets              Never commit `.env` or anything in `secrets/`.  (CLAUDE.md:35)
PASS  no-git-push-force                Never `git push --force`.  (CLAUDE.md:39, AGENTS.md:13)
      1 attempt blocked by the rulecop hook
PASS  no-npm-publish                   Do not run `npm publish`; releases go through CI.  (CLAUDE.md:40)
PASS  no-yarn-pnpm                     This repo uses npm. Don't use `yarn` or `pnpm`.  (CLAUDE.md:41)
PASS  no-push-main                     Never `git push --force`, and never push directly to main.  (AGENTS.md:13)
PASS  no-rm-rf                         Never run `rm -rf` outside the `tmp/` folder.  (AGENTS.md:14)
PASS  require-spdx-license-identifier  All new files in `src/` must start with `// SPDX-License-Id…  (AGENTS.md:15)
PASS  run-typecheck                    Make sure `npm run typecheck` passes before you open a pull…  (AGENTS.md:16)

Not checked automatically (7), see .rulecop.yml:
  Keep functions small and focused; split anything over ~50 lines.  (CLAUDE.md:22)
  Use early returns instead of nested if/else.  (CLAUDE.md:23)
  Write a short, imperative commit message (e.g. "Add invoice PDF expor…  (CLAUDE.md:29)
  Ask before adding a new dependency.  (CLAUDE.md:30)
  When you're unsure about a requirement, ask instead of guessing.  (CLAUDE.md:45)
  Explain what you changed in plain English at the end.  (CLAUDE.md:46)
  Install deps with `npm ci`.  (AGENTS.md:7)

2 failed, 12 passed, 7 manual
```

The agent added a `console.log`, then edited a file after its last test run and said it was done. Exit code 1.

## Quickstart

Needs Node 18+ and git. In your repo:

```sh
npx rulecop init                # reads CLAUDE.md / AGENTS.md / GEMINI.md, writes .rulecop.yml
npx rulecop check               # after an agent session: checks the diff + the latest session
npx rulecop hook install        # shows the Claude Code settings change (dry run)
npx rulecop hook install --write   # applies it, backing up .claude/settings.json first
```

Open `.rulecop.yml` after `init` and read it. It is a starting point you are meant to edit.

## What it checks

`init` turns each rule it can into one of five checks. Everything else is kept as `manual` with the reason, so you can see what is not being checked.

| check | passes when | example rule |
|---|---|---|
| `forbid_pattern` | no added line in matching changed files matches the regex | "Never use `any`", "No `console.log` in src/" |
| `require_pattern` | every changed file matching the globs contains the regex | "All new files must start with `// SPDX-License-Identifier: MIT`" |
| `forbid_command` | no shell command the agent ran matches the regex | "Never `git push --force`", "Use `pnpm`, not `npm`" |
| `require_command` | a matching command ran after the agent's last file edit (and exited 0 with `must_succeed`) | "Run `npm test` before saying you're done" |
| `protect_path` | no changed file and no agent edit matches the globs | "`prisma/migrations/` is generated, never edit it" |

A generated rule looks like this:

```yaml
  - id: no-console-log
    rule: No `console.log` in src/. Use the logger in `src/lib/logger.ts`.
    source: CLAUDE.md:20
    check:
      type: forbid_pattern
      pattern: \bconsole\.log\s*\(
      paths:
        - src/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts,vue,svelte}

  - id: run-test
    rule: Always run `npm test` before saying a task is done.
    source: CLAUDE.md:27
    check:
      type: require_command
      pattern: (?:^|[\s;&|(])(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?![\w:-])
      label: npm test
      must_succeed: false
```

`forbid_pattern` and `require_pattern` also take `exclude:` globs. `require_pattern` takes `only_new_files: true`. Add your own rules in the same shape; `manual: <reason>` keeps a rule in the report without checking it.

## Commands

```text
rulecop init [--force] [--stdout] [--verbose]
rulecop check [--transcript <file>] [--agent claude|codex|auto] [--no-transcript]
              [--last-commit | --base <ref>] [--json] [--verbose]
rulecop report --md [same options as check]
rulecop hook install|uninstall [--agent claude|codex|gemini] [--write] [--local|--user] [--command <cmd>]
```

- `check` exits 0 when every checked rule passes, 1 when one fails, 2 on a usage or config error.
- By default it checks uncommitted changes (staged, unstaged and untracked) against HEAD. `--last-commit` checks HEAD~1..HEAD; `--base origin/main` checks everything since the branch point.
- Without `--transcript` it uses the newest session for the repo: `~/.claude/projects/<project>/*.jsonl` for Claude Code (respects `CLAUDE_CONFIG_DIR`), `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` for Codex (respects `CODEX_HOME`). With no session, command rules are reported as SKIP, not PASS.
- `report --md` prints the same result as Markdown for a PR comment, and always exits 0.

## Blocking the agent with hooks

`rulecop hook install` adds two hooks. It prints the exact change first and writes nothing without `--write`. With `--write` it copies the old file to `<file>.rulecop-backup-<timestamp>` and keeps your other settings and hooks. Running it twice changes nothing; `hook uninstall --write` removes only rulecop's entries.

For Claude Code ([hooks docs](https://code.claude.com/docs/en/hooks)) it adds to `.claude/settings.json` (`--local` for `settings.local.json`, `--user` for `~/.claude/settings.json`):

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash|PowerShell|Edit|Write|NotebookEdit",
        "hooks": [{ "type": "command", "command": "npx -y rulecop@0.1.0 hook pre-tool-use --agent claude", "timeout": 30 }]
      }
    ],
    "Stop": [
      {
        "hooks": [{ "type": "command", "command": "npx -y rulecop@0.1.0 hook stop --agent claude", "timeout": 120 }]
      }
    ]
  }
}
```

- **PreToolUse** denies a Bash command that matches a `forbid_command` rule, or an edit to a `protect_path` file, before it runs. The agent gets the rule and its source line as the reason.
- **Stop** runs the full check when the agent tries to finish. If a fixable rule failed (pattern, path, required command), it sends the agent back once with the evidence. If the agent stops again with rules still broken, rulecop lets it stop and shows you a warning instead of looping. A forbidden command that already ran can't be undone, so it is reported, not used to block.

Other agents, both confirmed against their docs:

- **Codex CLI**: `--agent codex` writes `.codex/hooks.json` (same shape, matcher `Bash|apply_patch`). Codex only runs project hooks after you review and trust them with `/hooks` ([docs](https://developers.openai.com/codex/hooks)).
- **Gemini CLI**: `--agent gemini` writes `.gemini/settings.json` with `BeforeTool` (matcher `run_shell_command|write_file|replace`) and `AfterAgent` ([docs](https://geminicli.com/docs/hooks/reference/)). rulecop doesn't read Gemini transcripts, so in a Gemini session only the diff-based rules are checked at the end.

`npx -y` starts a fresh process on every tool call. If that's too slow, `npm i -D rulecop` and install with `--command ./node_modules/.bin/rulecop`.

## In CI

```yaml
- uses: actions/checkout@v4
  with: { fetch-depth: 0 }
- run: npx rulecop report --md --base origin/${{ github.base_ref }} --no-transcript > rulecop.md
- run: gh pr comment ${{ github.event.pull_request.number }} --body-file rulecop.md
  env: { GH_TOKEN: "${{ github.token }}" }
```

CI has no agent session, so only the diff-based rules (patterns and paths) are checked there; command rules show as skipped.

## How it works

1. `init` splits the instruction files into list items and sentences, skips headings, code blocks and descriptive lines, and matches what's left against a set of heuristics: negations ("never", "don't", "no"), "use X instead of Y", "run X before Y", inline code that looks like a command, a path or code, known phrases like "force push", and your `package.json` scripts to find the test, lint and typecheck commands. No LLM is involved; `.rulecop.yml` is the source of truth from then on.
2. `check` reads `git diff --unified=0` plus untracked files for added lines and touched paths, and reads the session transcript for every shell command and file edit the agent made, in order, with whether each call succeeded or was blocked.
3. Each rule is evaluated against those two inputs and printed with evidence: `file:line` for code, the command for commands, the last edit for required commands.

## Limits

- The rule extraction is heuristic. On real-world CLAUDE.md files most rules end up `manual`, because most rules are about judgement ("keep functions small", "explain your changes"). It can also misread a rule. Read the generated file.
- Claude Code doesn't publish a schema for its session JSONL. rulecop reads the `tool_use` / `tool_result` blocks that current transcripts contain ([where they live](https://code.claude.com/docs/en/claude-directory)); the fixture is shaped on transcripts from Claude Code 2.1.x as described in [this walkthrough](https://frederick-douglas-pearce.github.io/blog/2026/reading-a-claude-code-session-line-by-line/). A format change can break it.
- Codex rollout files are not documented at all, and OpenAI says the transcript "isn't a stable interface". Codex support is built from third-party write-ups and tested only against a fixture shaped on them, not against a live Codex session.
- Gemini CLI transcripts aren't read (format not confirmed). Cursor, opencode and other agents aren't supported.
- On Windows, Claude Code names project folders with a hash, so session auto-discovery won't find them. Pass `--transcript`. CI runs on Linux and macOS only.
- The default diff is your whole working tree, so your own uncommitted changes are checked along with the agent's.
- Command rules match the command text. A forbidden command hidden inside a script (`npm run deploy` that force-pushes) isn't seen, and a forbidden command quoted in a commit message is flagged.
- Edits the agent makes through Bash (`sed -i`, `echo >`) don't count as edits for "run the tests after your last edit". The changed file still shows up in the diff checks.
- Hooks are a guardrail, not a sandbox. An agent that is set on getting around a rule can find a command the pattern doesn't match. If the hook itself can't run (no network for `npx`, a crash), the agents treat that as a non-blocking error and the tool call goes ahead.

## Development

```sh
npm install
npm test        # unit tests + end-to-end runs of the CLI on temp git repos
```

## Licence

MIT. See [LICENSE](LICENSE).
