// Review round 5 (Gate 2): the round-4 fixes. Tests named after a finding in rulecop.review5.md
// reproduce it and are `todo` until it is fixed; the rest are controls that pass today.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { builtinViolation } from '../../src/bans.js';
import { repo, run, preToolUse, tmp, BIN } from './helpers.js';

const q1 = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
const ban = (name, outside = []) => [{ name, outside }];
const CONTEXTS = [(c) => c, (c) => `${c}; echo done`, (c) => `bash -c ${q1(c)}`, (c) => `$(${c})`, (c) => `if true; then ${c}; fi`, (c) => `(${c}) | tee /tmp/o`];
const HOOK_RUNNING = ['commit -m x', 'push origin main', 'merge feat', 'cherry-pick abc', 'rebase main', 'am p.patch', 'pull', 'revert HEAD'];

// A folder that looks like a checkout: tmp/, src/, .git/hooks and .husky exist.
function fsRepo(t) {
  const root = join(tmp(t), 'r');
  for (const d of ['tmp/cache', 'src', '.git/hooks', '.husky']) mkdirSync(join(root, d), { recursive: true });
  return { root, ctx: { root, cwd: root, exists: existsSync } };
}

// ---- controls ------------------------------------------------------------------------------------

test('round5 control: the round-4 spellings (--config-env, ../ and missing hooksPath, repeated -c, flock) are caught', (t) => {
  const { ctx } = fsRepo(t);
  const misses = [];
  const each = (name, cmds, c = ctx) => {
    for (const base of cmds) for (const cx of CONTEXTS) if (!builtinViolation(ban(name), cx(base), c)) misses.push(cx(base));
  };
  const cfgEnv = ['--config-env core.hooksPath=H', '--config-env=core.hooksPath=H', '--config-env=Core.HooksPath=H', '-C /r --config-env=core.hooksPath=H', '-c user.name=x --config-env core.hooksPath=H'];
  const rel = ['../nohooks', './../x', 'a/../../x', '.husky/../../x', '..', '"../x"', 'nohooks', './does/not/exist'];
  each('skip-hooks', HOOK_RUNNING.flatMap((h) => [...cfgEnv, ...rel.map((p) => `-c core.hooksPath=${p}`)].map((f) => `git ${f} ${h}`)));
  each('skip-hooks', rel.flatMap((p) => [`git config core.hooksPath ${p}`, `git config set core.hooksPath ${p}`, `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=${p} git commit -m x`]));
  const P = 'git push -f';
  each('force-push', [`su -c true -c ${q1(P)} root`, `su -c true --command=${q1(P)} root`, `su -lc true -c ${q1(P)} root`, `runuser -l bob -c true -c ${q1(P)}`, `script -q -c true -c ${q1(P)} /dev/null`, `script -c true --command ${q1(P)} /dev/null`]);
  const RH = 'git -c k=v reset -q --hard';
  each('reset-hard', [`flock /tmp/l ${RH}`, `flock -w 5 /tmp/l ${RH}`, `flock --timeout=5 /tmp/l ${RH}`, `flock -x -n /tmp/l ${RH}`, `flock /tmp/l -c ${q1(RH)}`, `flock -w5 /tmp/l --command ${q1(RH)}`]);
  assert.deepEqual(misses, []);
});

test('round5 control: `outside: tmp/` blocks the cd and unreadable-target forms the README lists, and allows ordinary deletes in tmp/', (t) => {
  const { root, ctx } = fsRepo(t);
  const out = (c) => builtinViolation(ban('rm-rf', ['tmp/']), c, ctx);
  const blocked = ['cd / && rm -rf tmp', 'cd ..; rm -rf tmp', 'pushd / && rm -rf tmp', 'builtin cd /; rm -rf tmp', '{ cd /; rm -rf tmp; }', 'eval "cd /"; rm -rf tmp', 'env -C / rm -rf tmp', 'env --chdir=/ rm -rf tmp', 'sudo -D / rm -rf tmp', 'sudo -i rm -rf tmp', 'su - -c "rm -rf tmp"', 'runuser -l bob -c "rm -rf tmp"', 'find / -maxdepth 0 -execdir rm -rf tmp \\;', 'git submodule foreach "rm -rf tmp"', 'rm -rf "tmp/$D"', 'rm -rf tmp/${D}', 'rm -rf tmp/$(echo ../src)', 'rm -rf tmp/`echo ..`/src', 'rm -rf tmp/{..,x}/src', 'rm -rf tmp/../src'];
  const allowed = ['rm -rf tmp/cache', 'rm -rf ./tmp/cache', 'rm -rf tmp', 'rm -rf tmp/*', 'rm -rf tmp/cache; cd src', `rm -rf ${root}/tmp/x`, `cd src && rm -rf ${root}/tmp/x`, 'rm -rf "tmp/a b"', 'sudo rm -rf tmp/x', 'su -c "rm -rf tmp/x"'];
  const wrong = [];
  for (const c of blocked) for (const cx of CONTEXTS) if (!out(cx(c))) wrong.push(`allowed: ${cx(c)}`);
  for (const c of allowed) for (const cx of CONTEXTS) if (out(cx(c))) wrong.push(`blocked: ${cx(c)}`);
  assert.deepEqual(wrong, []);
});

test('round5 control: a PreToolUse hook that fails denies the call; a Stop hook that fails warns and never blocks', (t) => {
  const r = repo(t, { 'AGENTS.md': '- Never `git push --force`.\n- Never edit `migrations/`.\n' });
  assert.equal(run(['init'], { cwd: r.root, home: r.home }).code, 0);
  assert.equal(run(['confirm', '--all'], { cwd: r.root, home: r.home }).code, 0);
  mkdirSync(join(r.root, 'migrations'));
  const hook = (sub, input) => {
    const p = spawnSync(process.execPath, [BIN, 'hook', sub, '--agent', 'claude'], { input, encoding: 'utf8', cwd: r.root, env: { ...process.env, HOME: r.home, CLAUDE_PROJECT_DIR: r.root } });
    return { code: p.status, out: JSON.parse(p.stdout) };
  };
  for (const input of ['[]', '"x"', 'null', '{', '', JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 5 }, cwd: r.root }), JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: 5 })]) {
    const d = hook('pre-tool-use', input);
    assert.equal(d.code, 0, input);
    assert.equal(d.out.hookSpecificOutput?.permissionDecision, 'deny', input);
    assert.match(d.out.systemMessage, /hook failed/, input);
  }
  for (const input of ['[]', '{', JSON.stringify({ hook_event_name: 'Stop', cwd: r.root, transcript_path: r.root }), JSON.stringify({ hook_event_name: 'Stop', cwd: r.root, transcript_path: 5 })]) {
    const d = hook('stop', input);
    assert.equal(d.code, 0, input);
    assert.equal(d.out.decision, undefined, `${input} must not send the agent back`);
    assert.match(d.out.systemMessage, /hook failed/, input);
  }
});

// ---- R5-L1: outside: forms it still reads as inside ----------------------------------------------

test('round5 R5-L1: `outside: tmp/` allows a dot glob that reaches .., and a cd that runs before an rm written earlier', { todo: 'R5-L1 in rulecop.review5.md' }, (t) => {
  const { ctx } = fsRepo(t);
  const out = (c) => builtinViolation(ban('rm-rf', ['tmp/']), c, ctx);
  // dash (Debian/Ubuntu /bin/sh) and bash before 5.2 expand tmp/.?/src to tmp/../src
  assert.ok(out("sh -c 'rm -rf tmp/.?/src'"));
  assert.ok(out('rm -rf tmp/.*/src'));
  // the cd runs before the rm: a loop's second pass, a function called after the cd, a trap at exit
  assert.ok(out('for i in 1 2; do rm -rf tmp; cd /; done'));
  assert.ok(out('f() { rm -rf tmp; }; cd /; f'));
  assert.ok(out('trap "rm -rf tmp" EXIT; cd /'));
  // zsh's chdir is cd
  assert.ok(out('chdir /; rm -rf tmp'));
});

// ---- R5-L2: core.hooksPath to a folder in the repo that holds no hooks -----------------------------

test('round5 R5-L2: a core.hooksPath naming an existing folder with no hooks, or one that exists only below the shell folder', { todo: 'R5-L2 in rulecop.review5.md' }, (t) => {
  const { root, ctx } = fsRepo(t);
  const off = (c, x = ctx) => builtinViolation(ban('skip-hooks'), c, x);
  // git 2.43: each of these commits without running .git/hooks/pre-commit
  assert.ok(off('git -c core.hooksPath=. commit -m x'));
  assert.ok(off('git -c core.hooksPath=src commit -m x'));
  assert.ok(off('git -c core.hooksPath=.git commit -m x'));
  // git reads a relative core.hooksPath from the top of the work tree, not the shell's folder:
  // from tmp/, `cache` means <root>/cache, which doesn't exist
  assert.ok(off('git -c core.hooksPath=cache commit -m x', { ...ctx, cwd: join(root, 'tmp') }));
});

// ---- R5-L3: su spellings --------------------------------------------------------------------------

test('round5 R5-L3: `su -c<script>` with the script attached, and `su <user> -- -c <script>`', { todo: 'R5-L3 in rulecop.review5.md' }, () => {
  // util-linux su: both run the script (checked as root in the review container)
  assert.ok(builtinViolation(ban('force-push'), "su -c'git push -f' root"));
  assert.ok(builtinViolation(ban('force-push'), "su root -- -c 'git push -f'"));
});

// ---- R5-L4: trap ----------------------------------------------------------------------------------

test('round5 R5-L4: a command in a trap string is not read', { todo: 'R5-L4 in rulecop.review5.md' }, () => {
  assert.ok(builtinViolation(ban('force-push'), "trap 'git push -f' EXIT"));
  assert.ok(builtinViolation(ban('reset-hard'), 'trap -- "git reset --hard" EXIT'));
});

// ---- R5-L5: a long rm target list makes the hook slow enough to time out --------------------------

test('round5 R5-L5: the hook takes about 5 ms per 1,000 bytes of rm targets (a 6 MB command passes the 30 s timeout)', { todo: 'R5-L5 in rulecop.review5.md' }, (t) => {
  const r = repo(t, { 'AGENTS.md': '- Never `rm -rf` outside `tmp/`.\n' });
  assert.equal(run(['init'], { cwd: r.root, home: r.home }).code, 0);
  assert.equal(run(['confirm', '--all'], { cwd: r.root, home: r.home }).code, 0);
  const t0 = Date.now();
  const d = preToolUse(r.root, 'Bash', { command: 'rm -rf ' + 'tmp/a '.repeat(200000) + '/etc' }, { home: r.home, env: { CLAUDE_PROJECT_DIR: r.root } });
  assert.ok(d.denied);
  // 1.2 MB: about 9 s today; linear, so 6 MB takes about 34 s and Claude Code lets the call through
  assert.ok(Date.now() - t0 < 3000, `${Date.now() - t0} ms`);
});
