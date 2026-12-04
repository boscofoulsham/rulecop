// Tests for the round-6 review fixes (rulecop.review6.md): R6-L1 dot globs with a POSIX class,
// R6-L2 core.hooksPath after git -C / --work-tree / cd, R6-L3 shell options after `su user --`,
// R6-L4 symlinks reached through a glob or followed by .., R6-L5 zsh short forms, and the
// edit-path checks running inside the hook's 15 s limit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, existsSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { builtinViolation } from '../src/bans.js';
import { commandsIn } from '../src/shell.js';
import { normalizeConfig } from '../src/config.js';
import { preToolDecision, realPathCached } from '../src/hooks.js';
import { gitHooksFolder, hooksFolderLookup } from '../src/git.js';
import { globToRegExp, bracketExpr } from '../src/glob.js';
import { tmp, git } from './review/helpers.js';

const ban = (name, outside = []) => [{ name, outside }];
const q1 = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
const CONTEXTS = [(c) => c, (c) => `${c}; echo done`, (c) => `bash -c ${q1(c)}`, (c) => `$(${c})`, (c) => `if true; then ${c}; fi`, (c) => `eval ${q1(c)}`];

// A real git repo (hooks in .git/hooks) with tmp/, src/ and .githooks/, and the hook's context.
function hookRepo(t, { lookup = true } = {}) {
  const root = join(tmp(t), 'r');
  mkdirSync(root);
  git(root, 'init', '-q');
  for (const d of ['tmp/cache', 'src', '.githooks', '.husky/_']) mkdirSync(join(root, d), { recursive: true });
  let h;
  const ctx = { root, cwd: root, exists: existsSync, realpath: realPathCached(), hooksFolder: () => (h === undefined ? (h = gitHooksFolder(root)) : h) };
  if (lookup) ctx.hooksFolderAt = hooksFolderLookup();
  return { root, ctx };
}

// ---- R6-L1 ----------------------------------------------------------------------------------------

test('R6-L1: a dot glob with a class that holds `.` counts as outside; one that cannot match `.` is fine', (t) => {
  const { ctx } = hookRepo(t);
  const out = (c) => builtinViolation(ban('rm-rf', ['tmp/']), c, ctx);
  const lib = (c) => builtinViolation(ban('rm-rf', ['tmp/']), c);
  const blocked = ['.[[:punct:]]', '.[[:print:]]', '.[[:graph:]]', '.[![:alpha:]]', '.[![:space:]]', '.[[=.=]]', '.[[.-.].]', '.[[:punct:]]*', '.[[:digit:][:punct:]]', '.[[:nosuch:]]', '.[[.period.]]'];
  const allowed = ['.[[:alpha:]]*', '.[[:digit:]]', '.[[=a=]]x', '.[![=.=]]', '.[a-z]*', '.[[.-.]]'];
  const wrong = [];
  for (const g of blocked) for (const cx of CONTEXTS) if (!out(cx(`rm -rf tmp/${g}/src`)) || !lib(cx(`rm -rf tmp/${g}/src`))) wrong.push(`allowed: ${g}`);
  for (const g of allowed) for (const cx of CONTEXTS) if (out(cx(`rm -rf tmp/${g}/src`)) || lib(cx(`rm -rf tmp/${g}/src`))) wrong.push(`blocked: ${g}`);
  assert.deepEqual(wrong, []);
});

test('R6-L1: the shared bracket reader (glob.js) reads classes, negation and a leading ]', () => {
  assert.deepEqual(bracketExpr('[[:punct:]]', 0).end, 10);
  assert.equal(bracketExpr('[abc', 0), null);
  assert.ok(bracketExpr('[[:nosuch:]]', 0).unknown);
  const m = (g, p) => globToRegExp(g).test(p);
  assert.ok(m('f[[:digit:]].txt', 'f1.txt') && !m('f[[:digit:]].txt', 'fa.txt'));
  assert.ok(m('f[!a].txt', 'fb.txt') && m('f[!a].txt', 'f!.txt') && !m('f[!a].txt', 'fa.txt'));
  assert.ok(m('f[]a].txt', 'f].txt') && m('f[]a].txt', 'fa.txt'));
  // a bracket never matches "/", negated or not
  assert.ok(!m('a[!x]b', 'a/b') && !m('a[[:punct:]]b', 'a/b'));
  assert.ok(m('src/[ab]*.ts', 'src/a1.ts') && !m('src/[ab]*.ts', 'src/c1.ts'));
});

// ---- R6-L2 ----------------------------------------------------------------------------------------

test('R6-L2: after git -C, --work-tree or --git-dir, the hooks folder of the repo they point at is asked from git', (t) => {
  const { root, ctx } = hookRepo(t);
  const off = (c, x = ctx) => builtinViolation(ban('skip-hooks'), c, x);
  // same repo through -C . / -C src / --work-tree=.: only .git/hooks is on, even with .githooks present
  for (const g of ['-C .', '-C src', '--work-tree=.', '--work-tree .', `--git-dir=${join(root, '.git')}`]) {
    assert.ok(!off(`git ${g} -c core.hooksPath=.git/hooks commit -m x`), g);
    for (const p of ['.githooks', '.husky', '.husky/_', 'src']) assert.ok(off(`git ${g} -c core.hooksPath=${p} commit -m x`), `${g} ${p}`);
  }
  // another repo whose hooks are in .husky/_: that folder is on there, .git/hooks isn't
  const other = join(root, '..', 'other');
  mkdirSync(join(other, '.husky', '_'), { recursive: true });
  git(other, 'init', '-q');
  git(other, 'config', 'core.hooksPath', '.husky/_');
  assert.ok(!off('git -C ../other -c core.hooksPath=.husky/_ commit -m x'));
  assert.ok(off('git -C ../other -c core.hooksPath=.git/hooks commit -m x'));
  assert.ok(off('export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=.git/hooks; git -C ../other commit -m x'));
  assert.ok(!off('export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=.git/hooks; git -C src commit -m x'));
  // a folder that isn't a repo, from a variable or a glob, or after a cd: it can't be checked, so off
  for (const c of ['git -C ../nope -c core.hooksPath=.git/hooks commit -m x', 'git -C $D -c core.hooksPath=.git/hooks commit -m x', 'git -C s* -c core.hooksPath=.git/hooks commit -m x', 'git -C ~/r -c core.hooksPath=.git/hooks commit -m x', 'cd src && git -c core.hooksPath=.git/hooks commit -m x', 'cd . && git config core.hooksPath .githooks']) {
    for (const cx of CONTEXTS) assert.ok(off(cx(c)), cx(c));
  }
  // git config with no value, or plain git -C: nothing to check
  assert.ok(!off('git -C src config core.hooksPath'));
  assert.ok(!off('git -C ../other commit -m x'));
  assert.ok(!off('cd src && git commit -m x'));
  // with no way to ask git about another repo (no hooksFolderAt), off too
  const { ctx: noLookup } = hookRepo(t, { lookup: false });
  assert.ok(off('git -C . -c core.hooksPath=.git/hooks commit -m x', noLookup));
  // and with no repo context at all (a plain check), the usual names still count as on
  assert.ok(!builtinViolation(ban('skip-hooks'), 'git -C . -c core.hooksPath=.husky commit -m x'));
});

test('R6-L2: the git lookups for other repos are cached and capped', (t) => {
  const { root } = hookRepo(t);
  const look = hooksFolderLookup({ max: 2 });
  assert.ok(look(root, ['-C', '.']));
  assert.equal(look(root, ['-C', '.']), look(root, ['-C', '.']));
  assert.ok(look(root, ['-C', 'src']));
  assert.equal(look(root, ['-C', 'tmp']), null, 'past the cap: unknown');
  // through the hook: git -C . with a folder that exists but isn't the repo's hooks folder is denied
  const cfg = normalizeConfig({ rules: [{ id: 'hooks', rule: 'x', confirmed: true, check: { type: 'forbid_command', builtin: 'skip-hooks' } }] });
  const decide = (command) => preToolDecision(cfg, { tool_name: 'Bash', tool_input: { command }, cwd: root }, root);
  assert.match(decide('git -C . -c core.hooksPath=.githooks commit -m x'), /blocked this/);
  assert.match(decide('cd src && git -c core.hooksPath=.githooks commit -m x'), /blocked this/);
  assert.equal(decide('git -C src -c core.hooksPath=.git/hooks commit -m x'), null);
});

// ---- R6-L3 ----------------------------------------------------------------------------------------

test('R6-L3: after `su user --`, the words are read as a shell command line', () => {
  const P = q1('git push -f');
  const hit = (c) => builtinViolation(ban('force-push'), c);
  const blocked = [`su root -- -o errexit -c ${P}`, `su root -- --norc -c ${P}`, `runuser bob -- --noprofile -c ${P}`, `su root -- --rcfile x -c ${P}`, `su root -- +o posix -ec ${P}`, `su -- root -o errexit -c ${P}`, `su -s /bin/bash root -- -c ${P}`, `su -- -c ${P}`, `su -l root -- -O extglob -c ${P}`, `su -g wheel root -- -c ${P}`];
  for (const c of blocked) for (const cx of CONTEXTS) assert.ok(hit(cx(c)), cx(c));
  // the user came before --, so script.sh is the script bash runs and -c is its argument
  assert.ok(!hit(`su root -- script.sh -c ${P}`));
  assert.ok(!hit('su root -- -c ls'));
});

// ---- R6-L4 ----------------------------------------------------------------------------------------

test('R6-L4: outside: walks a glob or a .. the way the shell and the kernel do', (t) => {
  const { root, ctx } = hookRepo(t);
  mkdirSync(join(root, 'tmp', 'a', 'x'), { recursive: true });
  const out = (c) => builtinViolation(ban('rm-rf', ['tmp/']), c, ctx);
  // no symlink yet: globs and .. inside tmp/ are fine
  for (const c of ['rm -rf tmp/*/x', 'rm -rf tmp/?/x', 'rm -rf tmp/a*/x', 'rm -rf tmp/[a]/x', 'rm -rf tmp/a/../cache', 'rm -rf tmp/*/../cache', 'rm -rf tmp/nomatch*/x', 'rm -rf tmp/*']) assert.ok(!out(c), c);
  mkdirSync(join(root, 'src', 'deep', 'x'), { recursive: true });
  symlinkSync('../src/deep', join(root, 'tmp', 'l'));
  for (const c of ['rm -rf tmp/*/x', 'rm -rf tmp/?/x', 'rm -rf tmp/l*/x', 'rm -rf tmp/[l]/x', 'rm -rf tmp/l/../x', 'rm -rf tmp/l/x/../../x', 'rm -rf tmp/*/', 'rm -rf tmp/a tmp/*/x']) {
    for (const cx of CONTEXTS) assert.ok(out(cx(c)), cx(c));
  }
  // still fine: a glob in the last part (rm removes the link, not what it points at), a .. that
  // stays in tmp/ through real folders, and a glob that only matches real folders
  for (const c of ['rm -rf tmp/l*', 'rm -rf tmp/a/../cache', 'rm -rf tmp/a*/x', 'rm -rf tmp/c*/x']) assert.ok(!out(c), c);
  // without the file system (check reading a transcript), nothing is walked
  assert.ok(!builtinViolation(ban('rm-rf', ['tmp/']), 'rm -rf tmp/*/x', { root, cwd: root }));
});

// ---- R6-L5 ----------------------------------------------------------------------------------------

test('R6-L5: zsh short forms are read (repeat, if/while with braces, always)', () => {
  const hit = (c) => builtinViolation([...ban('rm-rf'), ...ban('force-push')], c);
  const blocked = [
    'repeat 2 { rm -rf / }',
    'repeat 2 git push -f',
    'repeat 3 do rm -rf /; done',
    'if true { rm -rf / }',
    'while true { git push -f }',
    'until false { git push -f }',
    'if [[ -d x ]] { ls } elif true { git push -f } else { ls }',
    'if true { ls } else { rm -rf / }',
    '{ ls } always { git push -f }',
    'for i (1 2) { git push -f }',
    'if git push -f { ls }',
    // bash reads the same words as one command
    'if git commit { --no-verify; then :; fi',
  ];
  const wrong = blocked.flatMap((c) => CONTEXTS.map((cx) => cx(c))).filter((c) => !hit(c) && !builtinViolation(ban('skip-hooks'), c));
  assert.deepEqual(wrong, []);
  for (const c of ['repeat 2 echo hi', 'if true { echo "git push -f" }', 'echo { git push -f }', 'while read l { echo $l }', 'repeat 2 { ls }']) assert.ok(!hit(c), c);
  // repeat is a loop: a cd in it can run before a command written earlier
  const cmds = commandsIn('repeat 2 { rm -rf tmp/x; cd / }');
  assert.ok(cmds.every((a) => a.cwdMoved));
});

// ---- the edit-path checks run inside the 15 s limit ------------------------------------------------

test('edit-path checks: a huge patch runs inside the hook time limit and is denied past it', (t) => {
  const root = tmp(t);
  const cfg = normalizeConfig({ rules: [{ id: 'mig', rule: 'x', confirmed: true, check: { type: 'protect_path', paths: ['prisma/migrations/**'] } }] });
  let patch = '*** Begin Patch\n';
  for (let i = 0; i < 20000; i++) patch += `*** Add File: src/d${i % 50}/f${i}.js\n+x\n`;
  const notes = [];
  const decide = (p, limitMs) => preToolDecision(cfg, { tool_name: 'apply_patch', tool_input: { command: p + '*** End Patch\n' }, cwd: root }, root, { limitMs, onLimit: (w) => notes.push(w) });
  assert.equal(decide(patch, 60000), null);
  const r = decide(patch, 20);
  // which phase hits the limit first depends on the machine; either way the call is denied with a split hint
  assert.match(r, /checking (the files it changes|the tool call) took more than 1 second/);
  assert.match(r, /Split (the change|it) into smaller/);
  assert.equal(notes.length, 1);
  // and a protected path is still caught inside the limit
  assert.match(decide(patch + '*** Add File: prisma/migrations/001.sql\n+x\n', 60000), /mig:/);
});
