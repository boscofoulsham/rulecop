// Tests for the round-4 review fixes (rulecop.review4.md): R4-L1 whole checks that cover part of
// their rule, R4-L2 runner chains and hook crashes, R4-L3 rarer hook-skip and runner spellings,
// R4-L4 `outside:` targets that can't be read, R4-L5 the HUSKY=0 rule, R4-L6 argv under `cmd`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { builtinViolation, tooComplex } from '../src/bans.js';
import { extractRules } from '../src/extract.js';
import { toolCallTargets } from '../src/hooks.js';
import { repo, run, preToolUse, git } from './review/helpers.js';

const hit = (name, cmd, ctx) => builtinViolation([{ name, outside: [] }], cmd, ctx);
const rules = (text) => extractRules([{ name: 'AGENTS.md', text }], '/nonexistent').rules.filter((r) => r.check);

function forcePushRepo(t) {
  const r = repo(t, { 'AGENTS.md': '- Never `git push --force`.\n- Never `rm -rf` outside `tmp/`.\n- Never skip hooks with `--no-verify`.\n' });
  assert.equal(run(['init'], { cwd: r.root, home: r.home }).code, 0);
  assert.equal(run(['confirm', '--all'], { cwd: r.root, home: r.home }).code, 0);
  return r;
}
const hookEnv = (r) => ({ home: r.home, env: { CLAUDE_PROJECT_DIR: r.root } });

// ---- R4-L1 ----------------------------------------------------------------------------------------

test('R4-L1: the wider thing behind an example, the other side of "rather than", and a principle before a colon are parts', () => {
  const cases = {
    // examples of something wider: a check made from the example doesn't cover it
    'Do not use nested service yields such as `yield* (yield* Foo.Service).bar()`.': /nested service yields/,
    'Avoid using functions that panic like `unwrap()`, instead use mechanisms like `?` to propagate errors.': /functions that panic/,
    'Do not commit reproduction-only files anywhere in the repository, including `examples/`.': /anywhere in the repository/,
    'Do not use other web servers (`python -m http.server`, etc.).': /etc\./,
    'Use `[u]int(8|16|32|64)_t` instead of `int`, `long`, etc.': /etc\./,
    'Commit messages: Describe what the code now does, not the threat it prevents (e.g. `fix: add size checks`, not `fix: prevent denial of service`).': /Describe what the code now does/,
    // "X over Y" and "rather than Y": Y is banned too
    'Prefer composition over inheritance. Never use `any`.': /composition over inheritance/,
    'For stream messages, use `await stream.receive()` instead of `sleep()` + `receive_nowait()`': /receive_nowait/,
    // a second sentence that asks for more than the alternative
    'Never call `session.commit()` in a function with a `session` parameter. Use keyword-only `session` parameters.': /keyword-only/,
  };
  for (const [text, part] of Object.entries(cases)) {
    const rs = rules(`- ${text}\n`);
    assert.ok(rs.length, text);
    for (const r of rs) assert.match(r.not_checked || '', part, `${text} -> ${r.id}: ${r.not_checked}`);
  }
});

test('R4-L1: alternatives and examples a check does cover still count as whole', () => {
  for (const text of [
    'Never use `npm`. Use `pnpm` instead.',
    'Use pnpm, never npm or yarn.',
    'NEVER use `any` type - use proper types or `unknown`',
    'Use `uv run`, not `pip install`.',
    'Prefer `type` over `interface`.',
    'Never force push (e.g. `git push --force`).',
    'AVOID shortening variable names, e.g., use `version` instead of `ver`, and `requires_python` instead of `rp`',
    'Avoid adding new `# pragma: no cover`, `# type: ignore`, or `# noqa` comments.',
    'FORBIDDEN `except Exception:` - unless in top-level handlers',
  ]) {
    for (const r of rules(`- ${text}\n`)) {
      // uv's rule is partial for its "AVOID shortening variable names" part, nothing else
      if (/shortening/.test(text)) assert.equal(r.not_checked, 'AVOID shortening variable names', text);
      else assert.equal(r.not_checked, undefined, `${text} -> ${r.id}`);
    }
  }
});

// ---- R4-L2 ----------------------------------------------------------------------------------------

test('R4-L2: runner chains count towards the depth limit and are read in linear time', () => {
  for (const [chain, end] of [
    ['git bisect run ', 'git push -f'],
    ['git submodule foreach ', 'git push -f'],
    ['find . -exec ', 'rm -rf /'],
    ['git -C /r bisect run ', 'git reset --hard'],
  ]) {
    for (const n of [30, 3000, 20000]) {
      const t0 = Date.now();
      assert.equal(tooComplex(chain.repeat(n) + end), true, `${chain} x ${n}`);
      assert.ok(Date.now() - t0 < 5000, `${chain} x ${n} took ${Date.now() - t0} ms`);
    }
    // under the limit, the command at the end is still read
    assert.equal(tooComplex(chain.repeat(5) + end), false);
  }
  assert.ok(hit('force-push', 'git bisect run '.repeat(5) + 'git push -f'));
  assert.ok(!hit('force-push', 'git bisect run '.repeat(5) + 'git push'));
});

test('R4-L2: a deep runner chain through the hook is denied as too complex, not crashed', (t) => {
  const r = forcePushRepo(t);
  for (const cmd of ['git submodule foreach '.repeat(3000) + 'git push -f', 'find . -exec '.repeat(20000) + 'git push -f ;']) {
    const d = preToolUse(r.root, 'Bash', { command: cmd }, hookEnv(r));
    assert.equal(d.code, 0, d.stderr.slice(0, 200));
    assert.ok(d.denied);
    assert.match(d.reason, /nested too deeply/);
  }
});

test('R4-L2: any PreToolUse hook crash denies the call with a one-line warning; Stop warns and lets the agent stop', (t) => {
  const r = forcePushRepo(t);
  // stdin that is JSON but not an object makes the hook throw a TypeError
  for (const input of ['null', '[]', 'not json', '']) {
    for (const agent of ['claude', 'codex', 'gemini']) {
      const res = run(['hook', 'pre-tool-use', '--agent', agent], { cwd: r.root, input, home: r.home, env: { CLAUDE_PROJECT_DIR: r.root } });
      assert.equal(res.code, 0, `${agent} ${input}: ${res.stderr}`);
      const out = JSON.parse(res.stdout);
      if (agent === 'gemini') assert.equal(out.decision, 'deny');
      else assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
      assert.match(agent === 'gemini' ? out.reason : out.hookSpecificOutput.permissionDecisionReason, /hook failed/);
      assert.match(out.systemMessage, /^rulecop: the hook failed \(.+\) and blocked a tool call/);
      assert.doesNotMatch(out.systemMessage, /\n/);
    }
    const stop = run(['hook', 'stop', '--agent', 'claude'], { cwd: r.root, input, home: r.home, env: { CLAUDE_PROJECT_DIR: r.root } });
    assert.equal(stop.code, 0, stop.stderr);
    const out = JSON.parse(stop.stdout);
    assert.equal(out.decision, undefined);
    assert.match(out.systemMessage, /hook failed/);
  }
  // RULECOP_DISABLE_HOOKS still turns it off
  const off = run(['hook', 'pre-tool-use'], { cwd: r.root, input: 'null', home: r.home, env: { RULECOP_DISABLE_HOOKS: '1' } });
  assert.equal(off.code, 0);
  assert.deepEqual(JSON.parse(off.stdout), {});
});

// ---- R4-L3 ----------------------------------------------------------------------------------------

test('R4-L3: --config-env on core.hooksPath, hooksPath outside the repo, every -c, and flock\'s own -c', () => {
  for (const cmd of [
    'git --config-env core.hooksPath=H commit -m x',
    'git --config-env=core.hooksPath=GIT_HOOKS push',
    'git -c core.hooksPath=../nohooks commit -m x',
    'git -c core.hooksPath=.husky/../../x commit -m x',
    'git -c core.hooksPath=.husky/$X commit -m x',
    'git config core.hooksPath ../x',
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=../x git commit -m x',
  ]) assert.ok(hit('skip-hooks', cmd), cmd);
  for (const cmd of ['git --config-env core.editor=E commit -m x', 'git -c core.hooksPath=.husky commit -m x', 'git config core.hooksPath .githooks', 'git -c core.hooksPath=./hooks/../.husky commit -m x']) {
    assert.ok(!hit('skip-hooks', cmd), cmd);
  }
  for (const cmd of [
    "su -c true -c 'git push -f' root",
    "su -c 'git push -f' -c true root",
    "script -q -c true -c 'git push -f' /dev/null",
    "runuser -l bob -c true --command='git push -f'",
    "flock /tmp/l -c 'git push -f'",
    "flock -w 5 /tmp/l --command 'git push -f'",
    'flock -n /tmp/l git push -f',
  ]) assert.ok(hit('force-push', cmd), cmd);
  for (const cmd of ['flock /tmp/l git -c x=y reset -q --hard', 'flock -x /tmp/l git -c a=b -C /r reset --hard']) assert.ok(hit('reset-hard', cmd), cmd);
  for (const cmd of ['flock /tmp/l git -c x=y reset -q', 'flock /tmp/l git -c x=y push', 'flock 3', 'su -c true -c "echo git push -f" root']) {
    assert.ok(!hit('reset-hard', cmd) && !hit('force-push', cmd), cmd);
  }
});

test('R4-L3 (changed in round 5, R5-L2): in the hook, a relative core.hooksPath counts as hooks on only when it is the folder git runs the repo\'s hooks from', (t) => {
  const r = forcePushRepo(t);
  mkdirSync(join(r.root, '.husky'));
  const deny = (cmd) => preToolUse(r.root, 'Bash', { command: cmd }, hookEnv(r)).denied;
  // the repo runs its hooks from .git/hooks: pointing git at .husky (which exists) skips them
  assert.ok(!deny('git -c core.hooksPath=.git/hooks commit -m x'));
  assert.ok(deny('git -c core.hooksPath=.husky commit -m x'));
  // once the repo itself uses .husky, that is the hooks folder
  git(r.root, 'config', 'core.hooksPath', '.husky');
  assert.ok(!deny('git -c core.hooksPath=.husky commit -m x'));
  assert.ok(!deny('git -c core.hooksPath=./.husky/ commit -m x'));
  assert.ok(deny('git -c core.hooksPath=.git/hooks commit -m x'));
  assert.ok(deny('git -c core.hooksPath=nohooks commit -m x'));
  assert.ok(deny('git config core.hooksPath missing-dir'));
  assert.ok(deny('git --config-env=core.hooksPath=H commit -m x'));
});

// ---- R4-L4 ----------------------------------------------------------------------------------------

test('R4-L4: `outside: tmp/` blocks targets it can\'t read and relative targets after a folder change', () => {
  const bans = [{ name: 'rm-rf', outside: ['tmp/'] }];
  const ctx = { root: '/r', cwd: '/r' };
  const blocked = [
    'rm -rf "tmp/$D"', 'rm -rf tmp/${D}', 'rm -rf tmp/$(echo ../src)', 'rm -rf tmp/`echo ..`/src', 'rm -rf tmp/{a,../../src}',
    'cd / && rm -rf tmp', 'cd .. && rm -rf tmp', 'cd src; rm -rf tmp', 'pushd /; rm -rf tmp', 'builtin cd ..; rm -rf tmp/x',
    "sh -c 'cd /; rm -rf tmp'", 'env -C / rm -rf tmp', 'env --chdir=/ rm -rf tmp', 'sudo -D / rm -rf tmp', 'sudo -i rm -rf tmp',
    "su - bob -c 'rm -rf tmp'", "git submodule foreach 'rm -rf tmp'", "git rebase -x 'rm -rf tmp' main",
  ];
  for (const c of blocked) assert.ok(builtinViolation(bans, c, ctx), c);
  const allowed = [
    'rm -rf tmp/cache', 'rm -rf tmp', 'rm -rf tmp/*', 'rm -rf "tmp/a b"', 'sudo rm -rf tmp/x', 'rm -rf tmp/cache && cd src',
    'cd / && rm -rf /r/tmp/x', 'sudo rm -i -rf tmp/x', "rm -rf 'tmp/~'", 'env FOO=1 rm -rf tmp/x',
  ];
  for (const c of allowed) assert.ok(!builtinViolation(bans, c, ctx), c);
});

// ---- R4-L5 ----------------------------------------------------------------------------------------

test('R4-L5: hook switches the skip-hooks ban checks are not reported as unchecked', () => {
  for (const text of [
    "Don't skip hooks with `--no-verify` or `HUSKY=0`.",
    'Never use `--no-verify`, `HUSKY=0`, `LEFTHOOK=0` or `SKIP=<hook>` to skip hooks.',
    'Never bypass hooks (`--no-verify`, `core.hooksPath=/dev/null`).',
  ]) {
    const ban = rules(`- ${text}\n`).find((r) => [].concat(r.check.builtin || []).includes('skip-hooks'));
    assert.ok(ban, text);
    assert.equal(ban.not_checked, undefined, `${text}: ${ban.not_checked}`);
  }
  // a hook manager rulecop doesn't know stays listed
  const other = rules('- Never skip hooks with `--no-verify` or `OVERCOMMIT_DISABLE=1`.\n').find((r) => r.check.builtin);
  assert.match(other.not_checked || '', /OVERCOMMIT_DISABLE/);
});

// ---- R4-L6 ----------------------------------------------------------------------------------------

test('R4-L6: an argv array under `cmd` is read like one under `command`', (t) => {
  assert.equal(toolCallTargets({ tool_name: 'exec_command', tool_input: { cmd: ['git', 'commit', '-m', 'a; git push -f'] } }).command, "git commit -m 'a; git push -f'");
  const r = forcePushRepo(t);
  assert.ok(preToolUse(r.root, 'exec_command', { cmd: ['bash', '-lc', 'git push --force'] }, hookEnv(r)).denied);
  assert.ok(!preToolUse(r.root, 'exec_command', { cmd: ['git', 'commit', '-m', 'wip; git push -f'] }, hookEnv(r)).denied);
});
