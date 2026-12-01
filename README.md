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
read AGENTS.md: 7 rules (1 already covered)
wrote .rulecop.yml: 14 checks, 8 manual

  forbid_pattern     no-any                           CLAUDE.md:19, AGENTS.md:12
  forbid_pattern     no-console-log                   CLAUDE.md:20
  forbid_pattern     no-default-export                CLAUDE.md:21  (warn)
  require_command    run-test                         CLAUDE.md:27
  require_command    run-lint                         CLAUDE.md:28
  protect_path       protect-prisma-migrations        CLAUDE.md:34
  protect_path       protect-env-secrets              CLAUDE.md:35
  forbid_command     no-force-push                    CLAUDE.md:39, AGENTS.md:13
  forbid_command     no-npm-publish                   CLAUDE.md:40
  forbid_command     no-yarn-pnpm                     CLAUDE.md:41
  forbid_command     no-push-main-master              AGENTS.md:13
  forbid_command     no-rm-rf                         AGENTS.md:14
  require_pattern    require-spdx-license-identifier  AGENTS.md:15
  require_command    run-typecheck                    AGENTS.md:16
  manual             keep-functions-small-and         CLAUDE.md:22
  manual             use-early-returns-instead-of     CLAUDE.md:23
  ...

8 rules can't be checked mechanically. `rulecop init --force --llm` can propose checks or "judge" rules for them using your own claude/codex CLI or API key.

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
PASS  no-force-push                    Never `git push --force`.  (CLAUDE.md:39, AGENTS.md:13)
      1 attempt blocked by the rulecop hook
PASS  no-npm-publish                   Do not run `npm publish`; releases go through CI.  (CLAUDE.md:40)
PASS  no-yarn-pnpm                     This repo uses npm. Don't use `yarn` or `pnpm`.  (CLAUDE.md:41)
PASS  no-push-main-master              Never `git push --force`, and never push directly to main.  (AGENTS.md:13)
PASS  no-rm-rf                         Never run `rm -rf` outside the `tmp/` folder.  (AGENTS.md:14)
PASS  require-spdx-license-identifier  All new files in `src/` must start with `// SPDX-License-Id…  (AGENTS.md:15)
PASS  run-typecheck                    Make sure `npm run typecheck` passes before you open a pull…  (AGENTS.md:16)

Not checked automatically (8), see .rulecop.yml:
  Keep functions small and focused; split anything over ~50 lines.  (CLAUDE.md:22)
  Use early returns instead of nested if/else.  (CLAUDE.md:23)
  ...

2 failed, 12 passed, 8 manual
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

`init` turns each rule it can into one of these checks. Everything else is kept as `manual` with the reason, so you can see what is not being checked.

| check | passes when | example rule |
|---|---|---|
| `forbid_pattern` | no added line in matching changed files matches the regex | "Never use `any`", "Use `anyio`, not `asyncio`" |
| `require_pattern` | every changed file matching the globs contains the regex | "New files must start with `// SPDX-License-Identifier: MIT`" |
| `forbid_command` | no shell command the agent ran matches the regex | "Never `git push --force`", "No `/` in branch names", "Always set `CI=true` when running Playwright" |
| `require_command` | a matching command ran after the agent's last edit (`must_succeed`: and exited 0; `when_changed`: only if matching files changed; `before_first_edit`: before it started) | "Run `npm test` before saying you're done", "If you change Rust code, run `tools/lint.js`", "Always pull before starting" |
| `protect_path` | no changed file and no agent edit matches the globs (`only_new_files`: no new ones) | "`prisma/migrations/` is generated, never edit it" |
| `require_companion` | if files matching `when` changed, a file matching `with` changed too | "Write tests for new functionality", "Every PR needs a changeset" |
| `max_file_lines` | changed files stay within `max` lines; a file already over may not grow | "Source files stay at or below 1200 lines" |
| `commit_message` | the agent's commit messages match `require` / don't match `forbid` | "Use Conventional Commits", "Don't add `Co-Authored-By: Claude`" |
| `judge` | opt-in: an LLM reads the session and diff and answers the question (see below) | "Explain trade-offs before big refactors" |

Any check can have `level: warn`: it is reported but never fails the run. `init` uses it for soft wording ("prefer", "unless asked") and for bans on arbitrary identifiers, its least reliable guess.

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
      pattern: (?:^|[\s;&|(\x60/=])(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?![\w:-])
      label: npm test
      must_succeed: false
```

Add your own rules in the same shape; `manual: <reason>` keeps a rule in the report without checking it.

## How much of a real CLAUDE.md can it check?

Not much, without an LLM. I measured it on 80 public CLAUDE.md / AGENTS.md / GEMINI.md files from 77 popular repos (list and hashes in [`corpus/manifest.json`](corpus/manifest.json); `npm run corpus:fetch && npm run corpus:eval` reproduces it). Three random samples of rule-like lines were labelled by hand: not a rule, a rule that needs judgement, or a rule a diff/transcript/commit check can decide.

| version | sample | real rules | checkable at all | checked correctly by `init` | `init`'s checks that were right |
|---|---|---|---|---|---|
| 0.1.0 | tuning (100 lines) | 83 | 22 | 4 (4.8%) | 4 of 21 |
| tuned on that sample | tuning | 83 | 22 | 21 (25%) | 21 of 22 |
| same, scored **blind** | held-out (60 lines) | 48 | 12 | 2 (4.2%) | 2 of 4 |
| after fixing the general bugs the held-out exposed | held-out (no longer blind) | 48 | 12 | 9 (19%) | 9 of 9 |
| **current, scored blind** | test (50 lines) | 45 | 6 | 1 (2.2%) | 1 of 5 |

Only the blind rows tell you what to expect on your own file: **2–4% of real rules checked correctly**, with fewer than half of the generated checks right. The 25% on the tuning sample is what overfitting looks like. No heuristic was changed after the test sample was scored. Two things drive the low number:

- Only about 1 in 4 real rules can be decided mechanically at all (40 of 176 across the three samples). The rest are judgement: "keep changes focused", "read the tests before changing behaviour".
- The mechanical ones have a long tail of shapes. Regexes catch the common ones (force-push, protected paths, required commands, commit format, `X` not `Y`), not the rest.

So: run `init`, read `.rulecop.yml`, fix or delete what's wrong, and add the checks you care about by hand. For everything else there's `--llm`.

## Opt-in LLM help (`--llm`)

Off by default. Nothing leaves your machine unless you pass `--llm`, and rulecop prints what it is about to send first.

- `rulecop init --llm` sends the text of the rules the heuristics left `manual` (only the rule text, no code) and asks for a check, a `judge` rule, or a reason it can't be checked. Proposals are validated like hand-written config; invalid ones stay `manual`. Everything the LLM proposed is marked `proposed_by: llm` so you can review it.
- `rulecop check --llm` runs `judge` rules: it sends a session excerpt (messages, commands, edits) and the diff, and asks pass / fail / unclear per rule. A `fail` must quote the session; if the quote isn't actually in the session, rulecop downgrades it to unclear instead of trusting it. Without `--llm`, judge rules show as SKIP. Hooks never run judge rules.

It uses what you already have, in this order (or pick one with `--llm-backend`):

| backend | how it's called |
|---|---|
| `RULECOP_LLM_CMD` | any command that reads the prompt on stdin and prints JSON |
| `claude` on PATH | `claude -p --output-format json --json-schema … --tools "" --no-session-persistence` ([headless docs](https://code.claude.com/docs/en/headless)) |
| `codex` on PATH | `codex exec --ephemeral --sandbox read-only --output-schema … -o …` ([non-interactive docs](https://developers.openai.com/codex/noninteractive)) |
| `ANTHROPIC_API_KEY` | Messages API with structured output, model `claude-haiku-5-5` (override with `RULECOP_MODEL`) |
| `OPENAI_API_KEY` | Responses API with a strict JSON schema, model `gpt-6-luna` (override with `RULECOP_MODEL`) |

The nested `claude`/`codex` runs in a temp directory with rulecop's hooks turned off. I have not measured how good the LLM's proposals or verdicts are: the tests use a fake LLM, and `node scripts/corpus.js eval-llm --test` will score a real backend against the labelled samples if you run it with one.

## Commands

```text
rulecop init [--force] [--stdout] [--verbose] [--llm [--llm-backend <b>]]
rulecop check [--transcript <file>] [--agent claude|codex|auto] [--no-transcript]
              [--last-commit | --base <ref>] [--json] [--verbose] [--llm]
rulecop report --md [same options as check]
rulecop hook install|uninstall [--agent claude|codex|gemini] [--write] [--local|--user] [--command <cmd>]
```

- `check` exits 0 when every checked rule passes (warnings don't count), 1 when one fails, 2 on a usage or config error.
- By default it checks uncommitted changes (staged, unstaged and untracked) against HEAD. `--last-commit` checks HEAD~1..HEAD; `--base origin/main` checks everything since the branch point. Commit-message rules read the commits in that range plus any `git commit` the agent ran.
- Without `--transcript` it uses the newest session for the repo: `~/.claude/projects/<project>/*.jsonl` for Claude Code (respects `CLAUDE_CONFIG_DIR`), `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` for Codex (respects `CODEX_HOME`). With no session, command rules are reported as SKIP, not PASS.
- `report --md` prints the same result as Markdown for a PR comment, and always exits 0.

## Blocking the agent with hooks

`rulecop hook install` adds two hooks. It prints the exact change first and writes nothing without `--write`. With `--write` it copies the old file to `<file>.rulecop-backup-<timestamp>` and keeps your other settings and hooks. Running it twice changes nothing; `hook uninstall --write` removes only rulecop's entries.

For Claude Code ([hooks docs](https://code.claude.com/docs/en/hooks)) it adds this to `.claude/settings.json` (`--local` for `settings.local.json`, `--user` for `~/.claude/settings.json`), shown for a project with rulecop installed locally:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash|PowerShell|Edit|Write|NotebookEdit",
        "hooks": [{ "type": "command", "command": "\"${CLAUDE_PROJECT_DIR}/node_modules/.bin/rulecop\" hook pre-tool-use --agent claude", "timeout": 30 }]
      }
    ],
    "Stop": [
      {
        "hooks": [{ "type": "command", "command": "\"${CLAUDE_PROJECT_DIR}/node_modules/.bin/rulecop\" hook stop --agent claude", "timeout": 120 }]
      }
    ]
  }
}
```

`hook install` writes the fastest command it can find: `node_modules/.bin/rulecop` if the project has rulecop installed (referenced through `${CLAUDE_PROJECT_DIR}`, `$(git rev-parse --show-toplevel)` or `$GEMINI_PROJECT_DIR`), else a global `rulecop` on your PATH by absolute path, else `npx -y rulecop@<version>`. The npx fallback works but downloads on first use and adds startup time to every tool call, so `npm i -D rulecop` (or `-g`) and re-run `hook install` if you use the hooks a lot. `--command` overrides all of this.

- **PreToolUse** denies a Bash command that matches a `forbid_command` rule, or an edit to a `protect_path` file, before it runs. The agent gets the rule and its source line as the reason.
- **Stop** runs the full check when the agent tries to finish. If a fixable rule failed (pattern, path, required command), it sends the agent back once with the evidence. If the agent stops again with rules still broken, rulecop lets it stop and shows you a warning instead of looping. A forbidden command that already ran can't be undone, so it is reported, not used to block.

Other agents, both confirmed against their docs:

- **Codex CLI**: `--agent codex` writes `.codex/hooks.json` (same shape, matcher `Bash|apply_patch`). Codex only runs project hooks after you review and trust them with `/hooks` ([docs](https://developers.openai.com/codex/hooks)).
- **Gemini CLI**: `--agent gemini` writes `.gemini/settings.json` with `BeforeTool` (matcher `run_shell_command|write_file|replace`) and `AfterAgent` ([docs](https://geminicli.com/docs/hooks/reference/)). rulecop doesn't read Gemini transcripts, so in a Gemini session only the diff-based rules are checked at the end.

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

1. `init` splits the instruction files into list items and sentences, skips headings, code blocks and descriptive lines, and runs detectors for the rule shapes that showed up most in the corpus: required commands, protected paths, force-push and branch rules, `X` not `Y`, commit format and attribution, tests or changelog with changes, file length, secrets. It reads your `package.json` scripts to find the test, lint and typecheck commands. No LLM unless you pass `--llm`; `.rulecop.yml` is the source of truth from then on.
2. `check` reads `git diff --unified=0` plus untracked files for added lines and touched paths, and reads the session transcript for every shell command and file edit the agent made, in order, with whether each call succeeded or was blocked.
3. Each rule is evaluated against those two inputs and printed with evidence: `file:line` for code, the command for commands, the last edit for required commands.

## Limits

- Without `--llm`, `init` checks very little of a real CLAUDE.md: 2–4% of real rules on blind samples (see the table above), and more than half of its checks on those samples were wrong. Read the generated file. With `--llm` it can route the rest to judge rules, but I haven't measured their accuracy.
- Judge rules depend on the LLM. The quote check stops invented evidence; it doesn't stop a wrong reading of real evidence.
- Claude Code doesn't publish a schema for its session JSONL. rulecop reads the `tool_use` / `tool_result` blocks that current transcripts contain ([where they live](https://code.claude.com/docs/en/claude-directory)); the fixture is shaped on transcripts from Claude Code 2.1.x as described in [this walkthrough](https://frederick-douglas-pearce.github.io/blog/2026/reading-a-claude-code-session-line-by-line/). A format change can break it.
- Codex rollout files are not documented at all, and OpenAI says the transcript "isn't a stable interface". Codex support is built from third-party write-ups and tested only against a fixture shaped on them, not against a live Codex session.
- Gemini CLI transcripts aren't read (format not confirmed). Cursor, opencode and other agents aren't supported.
- On Windows, Claude Code names project folders with a hash, so session auto-discovery won't find them. Pass `--transcript`. CI runs on Linux and macOS only.
- The default diff is your whole working tree, so your own uncommitted changes are checked along with the agent's.
- Command rules match the command text. A forbidden command hidden inside a script (`npm run deploy` that force-pushes) isn't seen, and a forbidden command quoted in a commit message is flagged.
- Edits the agent makes through Bash (`sed -i`, `echo >`) don't count as edits for "run the tests after your last edit". The changed file still shows up in the diff checks.
- Function length ("functions under 50 lines") needs a parser; `max_file_lines` only measures whole files.
- Hooks are a guardrail, not a sandbox. An agent that is set on getting around a rule can find a command the pattern doesn't match. If the hook itself can't run (no network for `npx`, a crash), the agents treat that as a non-blocking error and the tool call goes ahead.

## Development

```sh
npm install
npm test        # unit tests + end-to-end runs of the CLI on temp git repos
```

## Licence

MIT. See [LICENSE](LICENSE).
