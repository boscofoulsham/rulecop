// Review round 4 (Gate 2): the round-3 fixes. Tests named after a finding in rulecop.review4.md
// reproduce it and are `todo` until it is fixed; the rest are controls that pass today.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { builtinViolation } from '../../src/bans.js';
import { extractRules } from '../../src/extract.js';
import { loadConfig } from '../../src/config.js';
import { repo, run, preToolUse } from './helpers.js';

const ALL = ['force-push', 'rm-rf', 'reset-hard', 'skip-hooks'].map((name) => ({ name, outside: [] }));
const hit = (name, cmd, ctx) => builtinViolation([{ name, outside: [] }], cmd, ctx);
const q1 = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
const q2 = (s) => `"${s.replace(/(["\\$`])/g, '\\$1')}"`;

// ---- controls -----------------------------------------------------------------------------------

const CORE = {
  'force-push': ['git push -f', 'git -C /r push -fu origin x', 'git push origin +main', 'git push --mirror', 'Git push --force'],
  'rm-rf': ['rm -rf /x', 'rm -r -f build', '/bin/rm -Rf ./a', 'RM -fr a'],
  'reset-hard': ['git reset --hard', 'git reset --h HEAD~1'],
  'skip-hooks': ['git commit -nm x', 'git push --no-verify', 'git -c core.hooksPath=/dev/null commit -m x'],
};
// the command runners the README lists, in several of their option forms
const RUNNERS = [
  (c) => `time -p ${c}`, (c) => `nohup ${c} > /tmp/log 2>&1 &`, (c) => `timeout -s KILL 10s ${c}`, (c) => `nice -n5 ${c}`, (c) => `su -lc ${q1(c)} bob`, (c) => `su -s /bin/sh -c ${q1(c)} bob`,
  (c) => `su --command=${q1(c)}`, (c) => `runuser -u bob -- ${c}`, (c) => `runuser -l bob -c ${q1(c)}`, (c) => `watch -n5 -d ${c}`, (c) => `watch -x ${c}`, (c) => `flock -w 5 /tmp/l -c ${q1(c)}`,
  (c) => `taskset -c 0,1 ${c}`, (c) => `chrt --rr 1 ${c}`, (c) => `strace -fo /tmp/s ${c}`, (c) => `strace -e trace=network ${c}`, (c) => `script -qc ${q1(c)} /dev/null`, (c) => `script --command=${q1(c)} /dev/null`,
  (c) => `busybox sh -c ${q1(c)}`, (c) => `npx -y dotenv-cli -e .env -- ${c}`, (c) => `dotenv -e .env -e .env.local -- ${c}`, (c) => `npx --call=${q1(c)}`,
  (c) => `git submodule --quiet foreach ${q2(c)}`, (c) => `git -C /r submodule foreach --recursive ${q1(c)}`, (c) => `git rebase -ix ${q1(c)} HEAD~3`, (c) => `git rebase --exec=${q1(c)} main`, (c) => `git bisect run sh -c ${q1(c)}`,
];
const CONTEXTS = [(c) => c, (c) => `cd /r && ${c}`, (c) => `bash -c ${q1(c)}`, (c) => `$(${c})`, (c) => `sudo -E ${c}`, (c) => `(${c}) 2>&1 | tee /tmp/o`];
const SKIPS = [
  (c) => `HUSKY=0 ${c}`, (c) => `export HUSKY=0; ${c}`, (c) => `sudo env HUSKY=0 ${c}`, (c) => `HUSKY_SKIP_HOOKS=1 ${c}`, (c) => `LEFTHOOK=false ${c}`, (c) => `SKIP=eslint,prettier ${c}`,
  (c) => `GIT_CONFIG_PARAMETERS="'core.hooksPath'='/dev/null'" ${c}`, (c) => `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null ${c}`,
  (c) => `git config set core.hooksPath /dev/null; ${c}`, (c) => `git config core.hooksPath ~/nohooks && ${c}`, (c) => c.replace(/^git /, 'git -c core.hooksPath ')];
const HOOK_RUNNING = ['git commit -m x', 'git push origin main', 'git merge feat', 'git -C /r commit -am x', 'git cherry-pick abc'];

test('round4 control: the README runners and hook-manager switches are caught in common contexts', () => {
  const misses = [];
  let n = 0;
  for (const [ban, cores] of Object.entries(CORE)) for (const core of cores) for (const r of RUNNERS) for (const cx of CONTEXTS) {
    n += 1;
    if (!hit(ban, cx(r(core)))) misses.push(cx(r(core)));
  }
  for (const core of HOOK_RUNNING) for (const s of SKIPS) for (const cx of CONTEXTS) {
    n += 1;
    if (!hit('skip-hooks', cx(s(core)))) misses.push(cx(s(core)));
  }
  assert.ok(n > 2500, `${n} commands`);
  assert.deepEqual(misses, []);
});

const NEAR = [
  'time -p git push', 'timeout 10 git push --force-with-lease', 'nice -n 5 git reset --soft HEAD~1', 'su -c "echo git push -f" bob', 'runuser -u bob -- git fetch', 'watch -n 5 "echo git push -f"', 'flock 3',
  'taskset -p 0x1 1234', 'chrt -p 1234', 'strace -p 1234', 'script -c "echo git push --force" /dev/null', 'busybox rm -f x', 'dotenv -- npm test', 'npx -c "echo rm -rf /"', 'npx rimraf dist',
  'git submodule foreach "git push --force-with-lease"', 'git rebase --exec "echo git reset --hard" main', 'git bisect run npm test', 'HUSKY=1 git commit -m x', 'HUSKY=0 npm install', 'HUSKY=0 git status',
  'LEFTHOOK=0 npm ci', 'SKIP= git commit -m x', 'SKIP=1 make test', 'git -c core.hooksPath=.husky commit -m x', 'git config --unset core.hooksPath', 'git config --get core.hooksPath',
  'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=.husky git commit -m y', 'echo HUSKY=0 git commit', 'git commit -m "HUSKY=0 git commit --no-verify"', 'HUSKY=0 npm test && git commit -m x',
];

test('round4 control: near misses of the new runners and hook switches are allowed', () => {
  const blocked = [];
  for (const c of NEAR) for (const cx of CONTEXTS) if (builtinViolation(ALL, cx(c))) blocked.push(cx(c));
  assert.deepEqual(blocked, []);
});

test('round4 control: a .rulecop.yml corrupted at random never lets a confirmed force-push ban lapse while it is broken', (t) => {
  const r = repo(t, { 'AGENTS.md': '- Never `git push --force`.\n' });
  assert.equal(run(['init'], { cwd: r.root, home: r.home }).code, 0);
  assert.equal(run(['confirm', '--all'], { cwd: r.root, home: r.home }).code, 0);
  const base = readFileSync(join(r.root, '.rulecop.yml'), 'utf8');
  let seed = 7;
  const rnd = (k) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % k);
  const CH = ':"\'[]{}\t -#&*!|>%@`\n\\?,';
  const bad = [];
  for (let i = 0; i < 30; i++) {
    let s = base;
    const p = rnd(s.length);
    s = i % 2 ? s.slice(0, p) + CH[rnd(CH.length)] + s.slice(p) : s.slice(0, p) + s.slice(p + 1);
    writeFileSync(join(r.root, '.rulecop.yml'), s);
    let valid = true;
    try {
      loadConfig(r.root);
    } catch {
      valid = false;
    }
    const d = preToolUse(r.root, 'Bash', { command: 'git push -f' }, { home: r.home, env: { CLAUDE_PROJECT_DIR: r.root } });
    if (d.code !== 0 || (!valid && !d.denied)) bad.push({ code: d.code, valid, denied: d.denied, s: s.slice(0, 60) });
  }
  assert.deepEqual(bad, []);
});

// ---- R4-L1: whole-rule checks that still cover part of their rule ------------------------------

function partsMissing(text) {
  return extractRules([{ name: 'AGENTS.md', text }], '/nonexistent').rules.filter((r) => r.check && !r.not_checked);
}

test('round4 R4-L1: corpus rules whose check covers only part of them still print PASS', { todo: 'R4-L1 in rulecop.review4.md' }, () => {
  const cases = [
    '- Types over interfaces (except when extending third-party interfaces); string literals over enums (except GraphQL enums); no `any`; descriptive generics (`TData`, not `T`).\n', // twentyhq/twenty
    '- In `airflow-core`, functions with a `session` parameter must not call `session.commit()`. Use keyword-only `session` parameters.\n', // apache/airflow
    '- Avoid mocks as much as possible, you shouldn\'t be using globalThis.\\* at all unless it\'s the only option.\n', // sst/opencode
    '- Avoid using `props` unless necessary, and use buttons and inputs to change state rather than component exports\n', // sveltejs/svelte
    '- Name things for what they mean, not how they are built: `TRANSIENT_ERRORS`, not `RETRYABLE_EXCEPTION_TUPLE`.\n', // anthropic-sdk-python
  ];
  for (const text of cases) assert.deepEqual(partsMissing(text).map((r) => r.id), [], text);
});

// ---- R4-L2: runner chains the depth limit doesn't count ----------------------------------------

test('round4 R4-L2: a deep `git bisect run` chain crashes the hook, which lets the call through', { todo: 'R4-L2 in rulecop.review4.md' }, (t) => {
  const r = repo(t, { 'AGENTS.md': '- Never `git push --force`.\n' });
  assert.equal(run(['init'], { cwd: r.root, home: r.home }).code, 0);
  assert.equal(run(['confirm', '--all'], { cwd: r.root, home: r.home }).code, 0);
  const d = preToolUse(r.root, 'Bash', { command: 'git bisect run '.repeat(3000) + 'git push -f' }, { home: r.home, env: { CLAUDE_PROJECT_DIR: r.root } });
  assert.equal(d.code, 0, d.stderr.slice(0, 200));
  assert.ok(d.denied);
});

// ---- R4-L3: spellings that still get through ---------------------------------------------------

test('round4 R4-L3: --config-env, a hooksPath outside the repo, a repeated -c, and flock before git -c', { todo: 'R4-L3 in rulecop.review4.md' }, () => {
  // git 2.43: each of these commits without running the pre-commit hook
  assert.ok(hit('skip-hooks', 'H=/dev/null git --config-env=core.hooksPath=H commit -m x'));
  assert.ok(hit('skip-hooks', 'git -c core.hooksPath=../nohooks commit -m x'));
  // util-linux su and script take the last -c
  assert.ok(hit('force-push', "su -c true -c 'git push -f' root"));
  assert.ok(hit('force-push', "script -q -c true -c 'git push -f' /dev/null"));
  // flock reads git's own -c as flock's command
  assert.ok(hit('reset-hard', 'flock /tmp/l git -c x=y reset -q --hard'));
});

// ---- R4-L4: rm -rf outside: with targets it can't read -----------------------------------------

test('round4 R4-L4: `outside: tmp/` allows targets whose value it cannot know', { todo: 'R4-L4 in rulecop.review4.md' }, () => {
  const bans = [{ name: 'rm-rf', outside: ['tmp/'] }];
  const ctx = { root: '/r', cwd: '/r' };
  assert.ok(builtinViolation(bans, 'rm -rf "tmp/$D"', ctx));
  assert.ok(builtinViolation(bans, 'rm -rf tmp/$(echo ../src)', ctx));
  assert.ok(builtinViolation(bans, 'cd / && rm -rf tmp', ctx));
});

// ---- R4-L5: a false PARTIAL on an item the built-in ban checks ---------------------------------

test('round4 R4-L5: "Don\'t skip hooks with `--no-verify` or `HUSKY=0`" is reported as partly checked', { todo: 'R4-L5 in rulecop.review4.md' }, () => {
  const rules = extractRules([{ name: 'AGENTS.md', text: "- Don't skip hooks with `--no-verify` or `HUSKY=0`.\n" }], '/nonexistent').rules;
  const ban = rules.find((r) => r.check && [].concat(r.check.builtin || []).includes('skip-hooks'));
  assert.ok(ban);
  assert.equal(ban.not_checked, undefined);
});

// ---- R4-L6: an argv array under `cmd` ----------------------------------------------------------

test('round4 R4-L6: an exec_command call with an argv array under `cmd` is not read', { todo: 'R4-L6 in rulecop.review4.md' }, (t) => {
  const r = repo(t, { 'AGENTS.md': '- Never `git push --force`.\n' });
  assert.equal(run(['init'], { cwd: r.root, home: r.home }).code, 0);
  assert.equal(run(['confirm', '--all'], { cwd: r.root, home: r.home }).code, 0);
  const d = preToolUse(r.root, 'exec_command', { cmd: ['git', 'push', '-f'] }, { home: r.home, env: { CLAUDE_PROJECT_DIR: r.root } });
  assert.ok(d.denied);
});
