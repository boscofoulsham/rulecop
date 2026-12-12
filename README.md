# rulecop

Checks an agent session and its git diff against the rules in your CLAUDE.md, AGENTS.md or GEMINI.md, and reports the rules the agent broke.

**Want to try it?** Follow the [Quick start](#quick-start-about-5-minutes).

**Read this before you rely on it.** `rulecop init` turns your rule file into checks by guessing, and the guesses are rough. On hand-labelled samples of real public rule files it checked **2–4% of real rules correctly**, and fewer than half of the checks it wrote were right ([numbers below](#how-much-of-a-real-claudemd-can-it-check)). Most rules ("keep changes focused") can't be checked mechanically at all. So `init` is a first draft: read `.rulecop.yml`, fix or delete what's wrong, and add the checks you care about. The optional blocking hooks enforce only the rules you have read and confirmed with `rulecop confirm`.

## The problem

You write "never use `any`", "run the tests before you say you're done" and "don't touch the migrations" into CLAUDE.md. The agent reads it, then does it anyway, and you find out in review. People keep reporting this: [Claude keeps adding verbose comments despite CLAUDE.md](https://github.com/anthropics/claude-code/issues/65961), [Claude reaches for sed/cat/grep in Bash instead of its own file tools](https://github.com/anthropics/claude-code/issues/19649), [style instructions drift back within a few turns](https://github.com/anthropics/claude-code/issues/77136), and on Hacker News: [why the push for agentic when models can barely follow a simple instruction?](https://news.ycombinator.com/item?id=45577080) and [writing a good CLAUDE.md](https://news.ycombinator.com/item?id=46098838).

Existing tools lint or sync the rule files ([agnix](https://github.com/agent-sh/agnix), [ruler](https://github.com/intellectronica/ruler)). rulecop checks what the agent did: the git diff and the session transcript.

## Demo

<!-- demo.gif: record with vhs demo.tape -->

What `init` does with a real file, [astral-sh/uv's AGENTS.md](https://github.com/astral-sh/uv/blob/main/AGENTS.md) (as fetched on 1 Dec 2026, hash in [`corpus/manifest.json`](corpus/manifest.json)):

```text
$ npx rulecop init
read AGENTS.md: 30 rules
wrote .rulecop.yml: 5 checks, 25 manual

  forbid_command     no-release-build                AGENTS.md:21  (warn)
  forbid_pattern     no-panic-unreachable-unwrap     AGENTS.md:22  (warn)  (partial)
  forbid_pattern     no-dangerous-triggers           AGENTS.md:38  (warn)  (partial)
  forbid_pattern     no-ver-rp                       AGENTS.md:41  (partial)
  require_companion  tests-with-changes              AGENTS.md:49  (partial)
  manual             read-contributing-md-for        AGENTS.md:1
  ...

4 checks cover only part of their rules (`check` shows PARTIAL, not PASS):
  no-panic-unreachable-unwrap: not checked: unsafe code, clippy rule ignores
  no-dangerous-triggers: not checked: extend the automation dispatcher in a separate pull request if it…
  no-ver-rp: not checked: AVOID shortening variable names
  tests-with-changes: not checked: `#[cfg(feature = "test-...")]`

25 rules can't be checked mechanically. `rulecop init --force --llm` can propose checks or "judge" rules for them using your own claude/codex CLI or API key.

These checks are guesses: on real files fewer than half were right. Read .rulecop.yml and fix or delete what's wrong.
next: `rulecop check` after an agent session. Hooks enforce nothing until you confirm rules (`rulecop confirm`).
```

5 checks from 30 rules, and `init` marks 4 of them as covering only part of their rule. Reading them by hand: the release-build, `panic!`/`.unwrap()` and `ver`/`rp` checks roughly match their rules (the first two as warnings). The `panic!` check misses two of the four things its rule bans, and the `ver`/`rp` check only bans the rule's two examples, not shortened names in general; `init` says so for both. The other two are wrong: `tests-with-changes` turns "check if a new test needs a `#[cfg(feature = …)]` gate" into "every code change needs a test change", and `no-dangerous-triggers` looks for a lint name in source files when the lint is suppressed in workflow YAML, so it never fires. You would delete those two.

`check` on a repo whose rule file was written for this demo (the fixture repo and Claude Code session in `test/fixtures`; `node scripts/make-demo.js /tmp/x/invoice-api --home /tmp/x` sets it up). On this file `init` made 14 checks from 22 rules, far more than on a typical real file:

```text
$ npx rulecop check
rulecop check  diff: working tree vs HEAD (3 files); claude session ~/.claude/projects/-tmp-x-invoice-api/7d2f6a1e-3c4b-4e8a-9f51-2b6c0d9e1a77.jsonl

FAIL     no-console-log                   No `console.log` in src/. Use the logger in `src/lib/logger…  (CLAUDE.md:20)
      src/routes/invoices.ts:23  console.log('rendering pdf for', invoice.id);
FAIL     run-test                         Always run `npm test` before saying a task is done.  (CLAUDE.md:27)
      last edit: src/lib/pdf.ts (Edit at 14:02:47)  `npm test` was not run after it
PARTIAL  protect-prisma-migrations        `prisma/migrations/` is generated. Never edit migration fil…  (CLAUDE.md:34)
      not checked: `npx prisma migrate dev`
PARTIAL  no-push-main-master              Never `git push --force`, and never push directly to main.  (AGENTS.md:13)
      not checked: `git push --force` (checked by no-force-push)
PASS     no-any                           TypeScript strict mode. Never use `any`; use `unknown` and …  (CLAUDE.md:19, AGENTS.md:12)
PASS     no-default-export                Prefer named exports. Don't use default exports.  (CLAUDE.md:21)
PASS     run-lint                         Run the linter before you commit.  (CLAUDE.md:28)
PASS     protect-env-secrets              Never commit `.env` or anything in `secrets/`.  (CLAUDE.md:35)
PASS     no-force-push                    Never `git push --force`.  (CLAUDE.md:39, AGENTS.md:13)
      1 attempt blocked by the rulecop hook
...
PASS     run-typecheck                    Make sure `npm run typecheck` passes before you open a pull…  (AGENTS.md:16)

Not checked automatically (8), see .rulecop.yml:
  Keep functions small and focused; split anything over ~50 lines.  (CLAUDE.md:22)
  Use early returns instead of nested if/else.  (CLAUDE.md:23)
  ...

2 failed, 10 passed, 2 partly checked, 8 manual
```

The agent added a `console.log`, then edited a file after its last test run and said it was done. Exit code 1.

## Quick start (about 5 minutes)

You need [Node.js](https://nodejs.org/) 22 or newer, [git](https://git-scm.com/downloads), and a terminal. No API key and no Claude Code account are needed. The steps below run rulecop on a small demo project with a saved agent session, so nothing here touches your own code.

### 1. Get the code

```sh
git clone https://github.com/boscofoulsham/rulecop.git
cd rulecop
npm install
```

### 2. Build the demo project

This makes a throwaway repo and a saved Claude Code session in a temporary folder. Your real `~/.claude` is not touched.

```sh
export RULECOP_SRC="$PWD"
DEMO="$(mktemp -d)"
node scripts/make-demo.js "$DEMO/invoice-api" --home "$DEMO"
```

It prints the paths it made. Then step into the demo and point `HOME` at it for this terminal only, so rulecop finds the saved session:

```sh
cd "$DEMO/invoice-api"
export HOME="$DEMO"
alias rulecop="node $RULECOP_SRC/bin/rulecop.js"
```

### 3. Turn the rules into checks

The demo repo has a `CLAUDE.md` and an `AGENTS.md`.

```sh
rulecop init
```

You should see `wrote .rulecop.yml: 14 checks, 8 manual`. Open `.rulecop.yml` to see what it wrote. `init` makes guesses, so on a real project you read every check.

### 4. Try it: check what the agent did

```sh
rulecop check
```

You should see something like this (the first lines of the report):

```text
FAIL     no-console-log                   No `console.log` in src/. Use the logger in `src/lib/logger…  (CLAUDE.md:20)
      src/routes/invoices.ts:23  console.log('rendering pdf for', invoice.id);
FAIL     run-test                         Always run `npm test` before saying a task is done.  (CLAUDE.md:27)
      last edit: src/lib/pdf.ts (Edit at 14:02:47)  `npm test` was not run after it
...
2 failed, 10 passed, 2 partly checked, 8 manual
```

The agent added a `console.log` and edited a file after its last test run. Exit code is 1 when a rule failed, 0 when none did. To see what the hooks would block, run `rulecop confirm`. It changes nothing.

### 5. Use it on your own project

In your repo, which needs a `CLAUDE.md`, `AGENTS.md` or `GEMINI.md`:

```sh
npx rulecop init     # writes .rulecop.yml and nothing else
```

Read `.rulecop.yml`, delete the wrong checks and fix the close ones. Then, after a Claude Code or Codex session in that repo:

```sh
npx rulecop check
```

With no session found, rules about commands are skipped and only the git diff is checked. Blocking the agent while it works is a separate, opt-in step: see [Optional: block the agent with hooks](#optional-block-the-agent-with-hooks).

### If something goes wrong

| What you see | Fix |
|---|---|
| Odd syntax errors, or npm warns about the Node version | Check `node -v`. It must be 22 or newer. Install it from [nodejs.org](https://nodejs.org/). |
| `rulecop: command not found` | The `alias` only lasts for one terminal. Run the `alias` line from step 2 again, or use `node "$RULECOP_SRC/bin/rulecop.js" check`. |
| `make-demo.js` says `… is not empty` | Use a fresh folder: run `DEMO="$(mktemp -d)"` again. |
| `check` says `no agent session` and shows SKIP | `HOME` is not pointing at the demo. Run `export HOME="$DEMO"` in the same terminal. |
| `no instruction files found` | Run `init` in a folder that has a `CLAUDE.md`, `AGENTS.md` or `GEMINI.md`. |
| `no .rulecop.yml in …; run rulecop init first` (exit 2) | Run `rulecop init` in that folder first. |

Running tests for the project itself is in [Development](#development).

## Optional: block the agent with hooks

Hooks can stop a forbidden command or a protected-file edit before it runs, and send the agent back once when it finishes with a rule broken. They act only on rules marked `confirmed: true`. `init` never sets that, so a fresh install blocks nothing.

```sh
npx rulecop confirm                  # lists what each rule would block in the hooks; changes nothing
npx rulecop confirm no-force-push protect-prisma-migrations   # confirm the ones you agree with
npx rulecop hook install             # prints the settings change (dry run)
npx rulecop hook install --write     # applies it
```

`confirm --review` asks about each rule in turn, and `confirm --undo <id>` takes one back. Rules at `level: warn` and `judge` rules are never enforced by hooks, even if confirmed. Details are in [Hooks](#hooks).

## What it checks

`init` turns each rule it can into one of these checks. Everything else is kept as `manual` with the reason, so you can see what is not being checked. When a check covers only part of its rule (the rule bans four things and the check finds two), `init` writes the rest under `not_checked:`, and `check` reports the rule as PARTIAL with that list instead of PASS. A check only counts as covering its whole rule when `init` can match every part of the rule to it: each code span the rule bans or requires, each item in a list ("amend, squash, or rebase"), and each separate instruction ("..., and do not post comments"). Everything else goes under `not_checked:`, and a secrets check always says which secrets it can't see. Codes given as examples of something wider ("functions that panic like `unwrap()`", "other web servers (`python -m http.server`, etc.)") leave the wider thing as a part, and so does the other side of "use X rather than Y" or "types over interfaces". On the corpus that marks 197 of the 340 checks as partial. It errs towards PARTIAL, and some of those are false: a rule's "use `X` instead" is skipped, but a positive instruction next to a ban often isn't. It can still miss: matching a part to a check is a word match. An independent review read the 154 checks the previous version reported as covering their whole rule, and found 11 that clearly don't and 5 more that arguably don't. This version marks 10 of those 16 as partial. The other 6 still print PASS, such as "review the diff and run `git diff --check`" (the review isn't checked), "every PR adds a changelog entry or carries the `skip-changelog` label" (only edits to `CHANGELOG.md` are), and "Never use star imports" (the check bans only the `import * as Foo` example). Nobody has re-read the 143 checks it now reports as whole, so expect more like these.

| check | passes when | example rule |
|---|---|---|
| `forbid_pattern` | no line the agent added, in matching changed files, matches the regex | "Never use `any`", "Use `anyio`, not `asyncio`" |
| `require_pattern` | every changed file matching the globs contains the regex | "New files must start with `// SPDX-License-Identifier: MIT`" |
| `forbid_command` | no shell command the agent ran matches the regex, or breaks a built-in ban (`builtin:` below) | "Never `git push --force`", "No `/` in branch names", "Always set `CI=true` when running Playwright" |
| `require_command` | a matching command ran after the agent's last edit (`must_succeed`: and exited 0; `when_changed`: only if matching files changed; `before_first_edit`: before it started) | "Run `npm test` before saying you're done", "If you change Rust code, run `tools/lint.js`", "Always pull before starting" |
| `protect_path` | no changed file and no agent edit matches the globs (`only_new_files`: no new ones) | "`prisma/migrations/` is generated, never edit it" |
| `require_companion` | if files matching `when` changed, a file matching `with` changed too | "Write tests for new functionality", "Every PR needs a changeset" |
| `max_file_lines` | changed files stay within `max` lines; a file already over may not grow | "Source files stay at or below 1200 lines" |
| `commit_message` | the agent's commit messages match `require` / don't match `forbid` (merge, revert, `fixup!` and `squash!` commits are skipped) | "Use Conventional Commits", "Don't add `Co-Authored-By: Claude`" |
| `judge` | opt-in: an LLM reads the session and diff and answers the question (see below) | "Explain trade-offs before big refactors" |

Globs in `.rulecop.yml` (`paths`, `when`, `with`, `when_changed`) are matched against paths from the repo root, with `/` between folders, as in the shell: `*` is any run of characters within one folder, `**` is any number of folders (`src/**/*.ts`, `prisma/migrations/**`), `?` is one character, `{ts,tsx}` is either one, and `[…]` is one character from a set: `[abc]`, `[a-z]`, `[[:digit:]]`, or not in it with `[!a]` (or `[^a]`). `*`, `?` and `[…]` never match a `/`. So `[` always starts a set: a Next.js route written as is, `app/[id]/page.tsx`, matches `app/i/page.tsx` and `app/d/page.tsx`, not the route itself. Write a literal `[` as `[[]`, and quote the glob, because YAML reads an unquoted `[` in a `[…]` list as the start of another list: `paths: ['app/[[]id]/page.tsx']` matches `app/[id]/page.tsx`. A backslash doesn't escape it (`app/\[id\]/page.tsx` matches no file).

For the four most common bans, `init` writes `builtin: force-push`, `rm-rf`, `reset-hard` or `skip-hooks` instead of a regex. These split the command line into the commands it runs (through `&&`, `;`, pipes, `$( )`, `sudo`, `env`, `xargs`, `sh -c '…'` and `find -exec`) and read git's and rm's own options, so the spellings agents actually use are caught: `git -C /repo push --force`, `git push -fu`, `git push origin +main`, `git push --mirror`, `git reset --h`, `rm -Rf`, `rm -r -f`, `/bin/rm -rf`, `git commit -n`, `git -c core.hooksPath=/dev/null commit`, `git --config-env core.hooksPath=VAR commit`, `HUSKY=0 git commit`. A `core.hooksPath` counts as turning hooks off when it points anywhere other than the folder git runs the repo's hooks from now (its configured `core.hooksPath`, else `.git/hooks`), read from the top of the work tree as git reads it: outside the repo (absolute, `~`, `../`, from a variable), or another folder in it (`.`, `src`, `.git`). That includes setting up a new hooks folder with `git config core.hooksPath .githooks`; run that yourself. With `git -C <dir>`, `--git-dir` or `--work-tree` (`-C .` included) it asks git for the hooks folder of the repo they point at. When it can't ask (after a `cd`, a folder from a variable or a glob, a folder that isn't a repo, or `GIT_DIR`, `GIT_WORK_TREE` or `GIT_COMMON_DIR` set for the command or earlier in the line), any `core.hooksPath` counts as off. Only when there is no repo to ask at all (not a git repo, git missing) do `.git/hooks`, `.husky`, `.husky/_` and `.githooks` count as on, and only if the folder exists. They also look inside other command runners: `time -p`, `nohup`, `timeout`, `nice`, `su -c` (also `su -c'…'` and `su user -- -c '…'`, with shell options like `-o errexit` or `--norc` before the `-c`), `runuser`, `watch`, `flock`, `taskset`, `strace`, `script -c`, `busybox`, `dotenv --`, `npx`, `git submodule foreach`, `git rebase -x` and `git bisect run`, and they read `trap '…' EXIT` actions like `eval` strings, and zsh's short forms (`repeat 3 { … }`, `if cond { … }`, `if [[ cond ]] cmd`, `while cond { … }`, `{ … } always { … }`) and its `noglob`, `nocorrect` and `-` prefixes. Variables set in front of a runner count for the commands it runs (`HUSKY=0 bash -c 'git commit'`, `GIT_WORK_TREE=src eval '…'`), and `readonly` and `local` assignments are read like `export`. A command nested deeper than the parser reads (24 levels of `$( )`, `sh -c` or `eval`, or 32 stacked wrappers like `sudo`) counts as breaking every built-in ban, and the hook says why. Text that only mentions the command (`echo "never git push --force"`, a commit message) doesn't match. `git push --force-with-lease` is allowed: it is the safe form many rule files recommend. If your rule forbids it too, add `pattern: \bgit\b.*--force-with-lease` next to the `builtin`. `rm-rf` takes `outside: tmp/` for "never `rm -rf` outside `tmp/`": a target is allowed when it is `tmp/` or inside it, read from the shell's folder, with absolute paths read against the repo root and, in the hook, symlinks followed, including one reached through a glob (`tmp/*/x`) or before a `..` (`tmp/link/../x`, where `..` goes up from wherever the link points, as in the kernel). `cd tmp && rm -rf cache` is still blocked, because the parser doesn't follow `cd`. It fails closed the other way too: a target it can't read (`tmp/$D`, `tmp/$(…)`, `tmp/{a,b}`, or a glob that can match `.` or `..`, like `tmp/.?/src` or `tmp/.[[:punct:]]/src`, which dash and bash before 5.2 expand to `tmp/../src`; a `[^…]` is read both as bash reads it, "not", and as dash does, where `^` is a plain character, so `tmp/.[^.]/src` counts too) counts as outside, and so does every relative target after a `cd`, `pushd`, zsh's `chdir` or a wrapper that changes folder (`env -C`, `sudo -D`, `sudo -i`, `su -`, `find -execdir`, `git submodule foreach`). In a line with a loop, a function or a `trap`, a command written before the `cd` can run after it, so a `cd` anywhere in that line counts for every target.

Any check can have `level: warn`: `check` reports it but it never fails the run, and the hooks ignore it. `init` uses it for soft wording ("prefer", "unless asked") and for bans on arbitrary identifiers, its least reliable guess.

A rule looks like this:

```yaml
  - id: no-console-log
    rule: No `console.log` in src/. Use the logger in `src/lib/logger.ts`.
    source: CLAUDE.md:20
    confirmed: true          # only if you want the hooks to enforce it; init never writes this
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

Not much, without an LLM. I measured it on 80 public CLAUDE.md / AGENTS.md / GEMINI.md files from 77 popular repos (list and hashes in [`corpus/manifest.json`](corpus/manifest.json); `npm run corpus:fetch && npm run corpus:eval` reproduces the current numbers). Three random samples of rule-like lines were labelled by hand: not a rule, a rule that needs judgement, or a rule a diff/transcript/commit check can decide.

| sample | real rules | checkable at all | checked correctly by `init` | `init`'s checks that were right | how it was scored |
|---|---|---|---|---|---|
| tuning (100 lines) | 83 | 22 | 4 (4.8%) | 4 of 21 | first version, before any tuning |
| tuning | 83 | 22 | 21 (25%) | 21 of 22 | after tuning on this sample: overfit, ignore |
| held-out (60 lines) | 48 | 12 | **2 (4.2%)** | **2 of 4** | **blind** |
| held-out | 48 | 12 | 9 (19%) | 9 of 9 | after fixing the bugs it exposed: no longer blind |
| test (50 lines) | 45 | 6 | **1 (2.2%)** | **1 of 5** | **blind** (1 Dec 2026) |
| test | 45 | 6 | 1 (2.2%) | 1 of 5 | current version, re-run 3 Dec 2026 |

The bold rows are the ones that tell you what to expect on your own file: **2–4% of real rules checked correctly**, and 3 of the 9 checks written on those samples were right. After the test sample was scored, I changed the heuristics again to fix a code review's findings (for example, no protected-path rule from a positive sentence). The test sample wasn't used to make those changes and its score didn't move, but it is no longer strictly blind. The 19% and 25% rows are what fitting to a sample looks like; don't read them as the expected result.

Across all 80 files the current version writes a check for 340 of 3,264 rule-like lines (10.4%), and marks 197 of those checks as covering only part of their rule; `npm run corpus:eval` prints both. That counts checks written, not checks that are right.

Two things drive the low number:

- Only about 1 in 4 real rules can be decided mechanically at all (40 of 176 across the three samples). The rest are judgement: "keep changes focused", "read the tests before changing behaviour".
- The mechanical ones have a long tail of shapes. Regexes catch the common ones (force-push, protected paths, required commands, commit format, `X` not `Y`), not the rest.

So: run `init`, read `.rulecop.yml`, fix or delete what's wrong, and add the checks you care about by hand. For everything else there's `--llm`.

## Opt-in LLM help (`--llm`)

Off by default. Nothing leaves your machine unless you pass `--llm`, and rulecop prints what it is about to send first. It doesn't ask for confirmation before sending.

- `rulecop init --llm` sends the text of the rules the heuristics left `manual` (only the rule text, no code) and asks for a check, a `judge` rule, or a reason it can't be checked. Proposals are compiled like hand-written config, and rulecop refuses ones that would match almost every command, line or file, or whose regex can hang. Refused proposals stay `manual` with the reason. A proposed check gets `not_checked:` too: the parts the model says it misses, plus the parts rulecop's own analysis finds. Everything the LLM proposed is marked `proposed_by: llm`, and like every other rule it isn't enforced by the hooks until you confirm it.
- `rulecop check --llm` runs `judge` rules: it sends a session excerpt (messages, commands, edits) and the diff, and asks pass / fail / unclear per rule. A `fail` must quote at least 20 characters of the session exactly; if the quote is shorter or isn't in the session, rulecop downgrades it to unclear. Without `--llm`, judge rules show as SKIP. Hooks never run judge rules.

It uses what you already have, in this order (or pick one with `--llm-backend`):

| backend | how it's called |
|---|---|
| `RULECOP_LLM_CMD` | any command that reads the prompt on stdin and prints JSON |
| `claude` on PATH | `claude -p --output-format json --json-schema … --tools "" --strict-mcp-config --no-session-persistence` ([headless docs](https://code.claude.com/docs/en/headless)) |
| `codex` on PATH | `codex exec --ephemeral --sandbox read-only --output-schema … -o …` ([non-interactive docs](https://developers.openai.com/codex/noninteractive)) |
| `ANTHROPIC_API_KEY` | Messages API with structured output, model `claude-haiku-5-5` (override with `RULECOP_MODEL`) |
| `OPENAI_API_KEY` | Responses API with a strict JSON schema, model `gpt-6-luna` (override with `RULECOP_MODEL`) |

The nested `claude`/`codex` runs in a temp directory with rulecop's hooks turned off, and `claude` runs without your MCP servers. I have not measured how good the LLM's proposals or verdicts are: the tests use a fake LLM, and `node scripts/corpus.js eval-llm --test` will score a real backend against the labelled samples if you run it with one.

## Commands

```text
rulecop init [--force] [--stdout] [--review] [--verbose] [--llm [--llm-backend <b>]]
rulecop check [--transcript <file>] [--agent claude|codex|auto] [--no-transcript]
              [--last-commit | --base <ref>] [--json] [--verbose] [--llm]
rulecop report --md [same options as check]
rulecop confirm [<id>...] [--all] [--undo] [--review]
rulecop hook install|uninstall [--agent claude|codex|gemini] [--write] [--local|--user] [--command <cmd>]
```

- `check` exits 0 when every checked rule passes (warnings don't count), 1 when one fails, 2 on a usage or config error.
- By default it checks uncommitted changes (staged, unstaged and untracked) against HEAD. `--last-commit` checks HEAD~1..HEAD; `--base origin/main` checks everything since the branch point. Commit-message rules read the commits in that range plus any `git commit` the agent ran.
- Pattern rules look only at lines the agent added: in the diff, and in the session, the changed lines of each Edit (not the unchanged context it carries).
- Without `--transcript` it uses the newest session for the repo: `~/.claude/projects/<project>/*.jsonl` for Claude Code (respects `CLAUDE_CONFIG_DIR`), `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` for Codex (respects `CODEX_HOME`). With no session, command rules are reported as SKIP, not PASS.
- `report --md` prints the same result as Markdown for a PR comment, and exits 0 whatever the results. It exits 2 if it can't run (outside a git repo, or no `.rulecop.yml`).
- `init --force` regenerates `.rulecop.yml` and keeps a confirmation when the regenerated rule has the same id and check. `init --review` runs `confirm --review` straight after.

## Hooks

`rulecop hook install` adds two hooks. It prints the exact change first and writes nothing without `--write`. With `--write` it backs up the old file to `~/.rulecop/backups/` (outside your repo, so a backup of `settings.local.json` can't be committed) and keeps your other settings and hooks. Running it twice changes nothing; `hook uninstall --write` removes only rulecop's entries, and deletes the settings file if nothing else is left in it.

For Claude Code ([hooks docs](https://code.claude.com/docs/en/hooks)) it adds this to `.claude/settings.json` (`--local` for `settings.local.json`, `--user` for `~/.claude/settings.json`). This is the output for a project without a local install:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash|PowerShell|Edit|Write|NotebookEdit",
        "hooks": [{ "type": "command", "command": "npx -y rulecop@0.1.2 hook pre-tool-use --agent claude", "timeout": 30 }]
      }
    ],
    "Stop": [
      {
        "hooks": [{ "type": "command", "command": "npx -y rulecop@0.1.2 hook stop --agent claude", "timeout": 120 }]
      }
    ]
  }
}
```

`hook install` writes the fastest command it can find: `node_modules/.bin/rulecop` if the project has rulecop installed (referenced through `${CLAUDE_PROJECT_DIR}`, `$(git rev-parse --show-toplevel)` or `$GEMINI_PROJECT_DIR`), else a global `rulecop` on your PATH by absolute path, else `npx -y rulecop@<version>` as above. The npx fallback works but downloads on first use and adds startup time to every tool call, so `npm i -D rulecop` (or `-g`) and re-run `hook install` if you use the hooks a lot. With a local install, the command is wrapped: if a teammate clones the repo without running `npm install`, the hook prints "rulecop is not installed in this project … Run npm install." and lets the call through, instead of failing on every tool call. `--command` overrides all of this.

- **PreToolUse** denies a Bash command that matches a confirmed `forbid_command` rule, or an edit to a file covered by a confirmed `protect_path` rule, before it runs. The agent gets the rule and its source line as the reason.
- **Stop** runs the full check when the agent tries to finish. If a confirmed, fixable rule failed (pattern, path, required command), it sends the agent back once with the evidence. If the agent stops again with rules still broken, rulecop lets it stop and shows you a warning instead of looping. A forbidden command that already ran can't be undone, so it is reported, not used to block.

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
2. `check` reads `git diff --unified=0` plus untracked files for added lines and touched paths, and reads the session transcript for every shell command and file edit the agent made, in order, with whether each call succeeded or was blocked. A path the agent wrote through a symlink to the repo (on macOS, `/tmp` and `$TMPDIR` are such links) counts as a path in the repo.
3. Each rule is evaluated against those two inputs and printed with evidence: `file:line` for code, the command for commands, the last edit for required commands.
4. The hooks load the `.rulecop.yml` of the agent's project (`CLAUDE_PROJECT_DIR` or `GEMINI_PROJECT_DIR`, else the nearest one at or above the shell's folder, so a shell inside a submodule still gets the outer project's rules), keep only confirmed rules, and check one tool call (PreToolUse) or the whole session (Stop). Edited paths are checked both as written and with symlinks resolved, and protected-path globs ignore case (macOS and Windows file systems do). In PreToolUse, command regexes run with a time limit, so a slow pattern can't stall every shell call: 10 seconds for all rules together, well under the hook's 30-second timeout. A confirmed rule that runs out of time fails closed: the call is denied, the agent is told why, and you get a warning. Reading the tool call has limits too: a command longer than 2,000,000 characters isn't read (counted on the command itself, as JavaScript counts string length, so an emoji counts as 2; a Codex command given as an argument list is counted after it is joined and shell-quoted, so it can hit the limit sooner; the byte size of the hook's JSON input doesn't matter, and the limit only applies when a confirmed command rule is in force), and all the checks together (the command's, and the paths an edit or a Codex patch changes) stop after 15 seconds, git lookups included: each one is given only the time left (and 5 seconds at most). Either way the call is denied with a one-line note.

## Limits

- Without `--llm`, `init` checks very little of a real CLAUDE.md: 2–4% of real rules on blind samples (see the table above), and most of its checks on those samples were wrong. Read the generated file. With `--llm` it can route the rest to judge rules, but I haven't measured their accuracy.
- Judge rules depend on the LLM. The quote check stops invented evidence; it doesn't stop a wrong reading of real evidence.
- Claude Code doesn't publish a schema for its session JSONL. rulecop reads the `tool_use` / `tool_result` blocks that current transcripts contain ([where they live](https://code.claude.com/docs/en/claude-directory)); the fixture is shaped on transcripts from Claude Code 2.1.x as described in [this walkthrough](https://frederick-douglas-pearce.github.io/blog/2026/reading-a-claude-code-session-line-by-line/). A format change can break it.
- Codex rollout files are not documented at all, and OpenAI says the transcript "isn't a stable interface". Codex support is built from third-party write-ups and tested only against a fixture shaped on them, not against a live Codex session.
- The hooks have been tested by feeding them the documented hook input, not inside live Claude Code, Codex or Gemini sessions.
- Gemini CLI transcripts aren't read (format not confirmed). Cursor, opencode and other agents aren't supported.
- On Windows, Claude Code names project folders with a hash, so session auto-discovery won't find them. Pass `--transcript`. CI runs on Linux and macOS only.
- The default diff is your whole working tree, so your own uncommitted changes are checked along with the agent's.
- Regex command rules match the command text, so a forbidden command quoted in a commit message is flagged by them. The built-in bans parse the command instead, but they don't run it: variables (`git push $FLAGS`), the value of `$( )`, aliases, shell functions called by name, git aliases (`git pf`, `git -c alias.p='!…'`), `cd` and commands piped into a shell (`echo … | sh`) aren't expanded (for `outside:`, a target that depends on them counts as outside), and commands run on another machine (`ssh host …`) or by runners it doesn't know (`pkexec` is read, `parallel` isn't) can get through. Hook managers switched off by an environment variable are caught for husky, lefthook and pre-commit (`HUSKY=0`, `LEFTHOOK=0`, `SKIP=…`), not for others. PowerShell commands are read as POSIX shell after dropping backtick escapes, so PowerShell-only syntax isn't understood. zsh's short forms are read (`repeat`, `if`/`elif`/`while`/`until` with braces, `for x (…) …`, `foreach … end`, `always`); other zsh-only syntax isn't, such as a glob qualifier that runs code (`ls *(e:'git push -f':)`). A forbidden command inside a script (`npm run deploy` that force-pushes, `bash deploy.sh`, `python -c …`) isn't seen by either, and for `outside:` neither is a `cd` inside a sourced script (`source env.sh`, `. ./env.sh`).
- Edits the agent makes through Bash (`sed -i`, `echo >`) don't count as edits for "run the tests after your last edit", and the PreToolUse hook doesn't see them as edits to protected paths. The changed file still shows up in the diff checks.
- Function length ("functions under 50 lines") needs a parser; `max_file_lines` only measures whole files.
- `init` still guesses wrong, and some wrong guesses are bans: on the corpus, a "no `get`" naming rule becomes a code pattern, and "do NOT amend commits that have already been pushed" bans every `git commit --amend`. It no longer writes a ban that blocks a command the same rule tells the agent to use (bun's "never `bun test` … always use `bun bd test`" gave a ban on every `bun` command), a `find` ban from a naming rule, a `git commit --amend` ban from a sentence that only describes amending, or a ban on every `gh pr create` from "never open a PR against `main`" (it now bans PRs into `main` only) or from a conditional sentence. Read `rulecop confirm` before confirming anything.
- Hooks are a guardrail, not a sandbox. An agent that is set on getting around a rule can find a command the pattern doesn't match. If the hook itself can't run (no network for `npx`, the process killed for running out of memory, the agent's hook timeout: on a machine so overloaded that the whole hook takes over 30 seconds even with the limits above) the tool call goes ahead. If it runs and fails (bad input, a bug), it blocks the call and tells you why in one line. A confirmed rule whose regex runs out of time blocks the call instead, and so does a `.rulecop.yml` the hook can't parse: every shell call and edit is blocked, except an edit to `.rulecop.yml` itself, and you get a warning until it is fixed (`RULECOP_DISABLE_HOOKS=1` turns the hooks off).

## Development

```sh
npm install
npm test        # unit tests + end-to-end runs of the CLI on temp git repos
```

## Licence

MIT. See [LICENSE](LICENSE).
