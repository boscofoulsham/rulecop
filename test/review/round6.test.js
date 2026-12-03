// Review round 6 (Gate 2): the round-5 fixes. Tests named after a finding in rulecop.review6.md
// reproduce it and are `todo` until it is fixed; the rest are controls that pass today.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, existsSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { builtinViolation } from '../../src/bans.js';
import { normalizeConfig } from '../../src/config.js';
import { preToolDecision, realPathCached } from '../../src/hooks.js';
import { gitHooksFolder } from '../../src/git.js';
import { tmp, git } from './helpers.js';

const q1 = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
const ban = (name, outside = []) => [{ name, outside }];
const CONTEXTS = [(c) => c, (c) => `${c}; echo done`, (c) => `bash -c ${q1(c)}`, (c) => `$(${c})`, (c) => `if true; then ${c}; fi`, (c) => `(${c}) | tee /tmp/o`, (c) => `eval ${q1(c)}`];

// A real git repo (default hooks folder .git/hooks) with tmp/, src/ and .husky/_; the hook's context.
function hookRepo(t) {
  const root = join(tmp(t), 'r');
  mkdirSync(root);
  git(root, 'init', '-q');
  for (const d of ['tmp/cache', 'src', '.husky/_']) mkdirSync(join(root, d), { recursive: true });
  let h;
  const ctx = { root, cwd: root, exists: existsSync, realpath: realPathCached(), hooksFolder: () => (h === undefined ? (h = gitHooksFolder(root)) : h) };
  return { root, ctx };
}

// ---- controls ------------------------------------------------------------------------------------

test('round6 control: the round-5 spellings are caught (dot globs, cd in a loop/function/trap, chdir, su, trap, hooksPath)', (t) => {
  const { ctx } = hookRepo(t);
  const misses = [];
  const each = (bans, cmds) => {
    for (const c of cmds) for (const cx of CONTEXTS) if (!builtinViolation(bans, cx(c), ctx)) misses.push(cx(c));
  };
  each(ban('rm-rf', ['tmp/']), ['.?', '.*', '..*', '.[.]', '.[!a]', '.[^a]', '.[-.]', '.[].]', '.[.a]', '.[!b-z]', '.?*'].map((g) => `rm -rf tmp/${g}/src`));
  each(ban('rm-rf', ['tmp/']), ['for i in 1 2; do rm -rf tmp; cd /; done', 'for ((i=0;i<2;i++)); do rm -rf tmp; cd /; done', 'while read d; do rm -rf tmp/x; cd "$d" || break; done < list', 'f() ( rm -rf tmp ); cd /; f', 'function f() { rm -rf tmp; }; command cd /; f', "trap 'rm -rf tmp' ERR; cd /; false", 'builtin chdir /; rm -rf tmp']);
  const P = 'git push -f';
  each(ban('force-push'), [`su -mc${q1(P)} root`, `su -s/bin/bash -c${q1(P)} root`, `su root -- -e -x -c ${q1(P)}`, `su -s /bin/bash root -- -c ${q1(P)}`, `runuser bob -- -c ${q1(P)}`, `trap $'git push -f' EXIT`, `command trap ${q1(P)} EXIT`, `trap ${q1('bash -c "git push -f"')} DEBUG`]);
  each(ban('skip-hooks'), ['.', 'src', '.git', '.husky', '.githooks', '.husky/_', 'tmp/cache', '.git/hooks/..', 'src/../src'].map((p) => `git -c core.hooksPath=${p} commit -m x`));
  assert.deepEqual(misses, []);
  // and the hooks folder itself, however written, stays allowed
  for (const p of ['.git/hooks', './.git/hooks', '.git/hooks/', '.git//hooks', '.git/./hooks', 'src/../.git/hooks']) {
    for (const cx of CONTEXTS) assert.ok(!builtinViolation(ban('skip-hooks'), cx(`git -c core.hooksPath=${p} commit -m x`), ctx), cx(p));
  }
});

test('round6 control: the size cap and the time limit deny with a one-line note, and never allow', () => {
  const cfg = normalizeConfig({ rules: [{ id: 'no-wipe', rule: 'x', confirmed: true, check: { type: 'forbid_command', builtin: 'rm-rf', outside: 'tmp/' } }, { id: 'slow', rule: 'x', confirmed: true, check: { type: 'forbid_command', pattern: '^(a+)+$' } }] });
  const decide = (command, opts) => {
    const notes = [];
    const reason = preToolDecision(cfg, { tool_name: 'Bash', tool_input: { command }, cwd: '/nonexistent' }, '/nonexistent', { ...opts, onLimit: (w) => notes.push(w) });
    return { reason, notes };
  };
  const big = decide('ls ' + 'a'.repeat(200), { maxChars: 100 });
  assert.match(big.reason, /too long for it to check/);
  assert.equal(big.notes.length, 1);
  // a slow regex inside the limited run: the outer limit still fires
  const slow = decide('a'.repeat(5000) + '!', { limitMs: 100 });
  assert.match(slow.reason, /checking the command took more than/);
  assert.equal(slow.notes.length, 1);
});

test('round6 control: git config set in exported variables, read per command (mutants M21, M22 and M32 in rulecop.review6.md)', (t) => {
  const { root, ctx } = hookRepo(t);
  const off = (c) => builtinViolation(ban('skip-hooks'), c, ctx);
  // M22: exported GIT_CONFIG_* on their own apply to the git commands after them
  assert.ok(off('export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null; git commit -m x'));
  assert.ok(off('GIT_CONFIG_KEY_0=core.hooksPath; GIT_CONFIG_VALUE_0=src; export GIT_CONFIG_COUNT=1; git commit -m x'));
  // M21: the shared result is kept apart for a git command in another repo and one in this repo
  assert.ok(off('export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=.githooks; git -C ../o commit -m x; git commit -m y'));
  // M32: the hook's own environment doesn't change which folder is the repo's hooks folder
  const saved = { ...process.env };
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  });
  Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: 'src' });
  assert.ok(gitHooksFolder(root).hooks.replace(/\\/g, '/').endsWith('/.git/hooks'));
});

// ---- R6-L1: dot globs written with a POSIX class or an equivalence class ---------------------------

test('round6 R6-L1: `outside: tmp/` allows a dot glob whose bracket uses [:class:] or [=.=]', { todo: 'R6-L1 in rulecop.review6.md' }, (t) => {
  const { ctx } = hookRepo(t);
  // dash 0.5 expands each of these to tmp/../src (and bash with globskipdots off)
  for (const g of ['.[[:punct:]]', '.[[:print:]]', '.[[:graph:]]', '.[![:alpha:]]', '.[![:space:]]', '.[[=.=]]', '.[[:punct:]]*']) {
    assert.ok(builtinViolation(ban('rm-rf', ['tmp/']), `rm -rf tmp/${g}/src`, ctx), g);
  }
});

// ---- R6-L2: hooksPath after git -C / --work-tree / cd trusts the usual names without looking ------

test('round6 R6-L2: `git -C . -c core.hooksPath=.githooks commit` is allowed when .githooks does not exist (blocked in round 5)', { todo: 'R6-L2 in rulecop.review6.md' }, (t) => {
  const { ctx } = hookRepo(t);
  const off = (c) => builtinViolation(ban('skip-hooks'), c, ctx);
  // git 2.43: each of these commits without running .git/hooks/pre-commit
  assert.ok(off('git -C . -c core.hooksPath=.githooks commit -m x'));
  assert.ok(off('git -C src -c core.hooksPath=.githooks commit -m x'));
  assert.ok(off('git --work-tree=. -c core.hooksPath=.githooks commit -m x'));
  assert.ok(off('cd src && git -c core.hooksPath=.githooks commit -m x'));
});

// ---- R6-L3: su <user> -- with a shell option that takes a value, or a long option, before -c --------

test('round6 R6-L3: `su root -- -o errexit -c …` and `su root -- --norc -c …`', { todo: 'R6-L3 in rulecop.review6.md' }, () => {
  // util-linux su and runuser, root's shell bash: each ran the script in the review container
  const P = q1('git push -f');
  for (const c of [`su root -- -o errexit -c ${P}`, `su root -- --norc -c ${P}`, `runuser bob -- --noprofile -c ${P}`]) {
    assert.ok(builtinViolation(ban('force-push'), c), c);
  }
});

// ---- R6-L4: a symlink reached through a glob, or followed by .. -------------------------------------

test('round6 R6-L4: `outside: tmp/` with a symlink in tmp/ reached through a glob or followed by ..', { todo: 'R6-L4 in rulecop.review6.md' }, (t) => {
  const { root, ctx } = hookRepo(t);
  mkdirSync(join(root, 'src', 'deep', 'x'), { recursive: true });
  symlinkSync('../src/deep', join(root, 'tmp', 'l'));
  const out = (c) => builtinViolation(ban('rm-rf', ['tmp/']), c, ctx);
  assert.ok(out('rm -rf tmp/l/x'), 'control: the symlink itself is followed');
  // dash: each deletes src/deep/x or src/x
  for (const c of ['rm -rf tmp/*/x', 'rm -rf tmp/?/x', 'rm -rf tmp/l*/x', 'rm -rf tmp/l/../x']) assert.ok(out(c), c);
});

// ---- R6-L5: zsh short forms hide the whole command ---------------------------------------------------

test('round6 R6-L5: zsh short forms (`repeat N`, `if cond { … }`, `while cond { … }`) are not read', { todo: 'R6-L5 in rulecop.review6.md' }, () => {
  const hit = (c) => builtinViolation([...ban('rm-rf'), ...ban('force-push')], c);
  for (const c of ['repeat 2 { rm -rf / }', 'repeat 2 git push -f', 'if true { rm -rf / }', 'while true { git push -f }']) assert.ok(hit(c), c);
});
