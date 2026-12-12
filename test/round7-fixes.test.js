// Tests for the round-7 review fixes (rulecop.review7.md): R7-L1, `.[^.]` read the way dash reads
// it too; R7-L2, a plain argument named `always` (or `then` after `repeat N`) no longer splits the
// command; R7-L3, zsh's `noglob`, `nocorrect`, `-` and `if [[ … ]] cmd`; R7-L4, GIT_DIR and
// GIT_WORK_TREE in the environment; R7-L5, the 15 s limit holds with a git lookup hanging; and
// R7-L6, the README's glob example for a Next.js route. Each zsh form below was run with zsh 5.9
// (`zsh -f -c`), each dash glob with dash 0.5, and each git form with git 2.43, to see what it does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { builtinViolation } from '../src/bans.js';
import { globToRegExp, matchesAny } from '../src/glob.js';
import { loadConfig, normalizeConfig } from '../src/config.js';
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { preToolDecision, realPathCached } from '../src/hooks.js';
import { gitHooksFolder, hooksFolderLookup } from '../src/git.js';
import { join } from 'node:path';
import { tmp, git } from './review/helpers.js';

const ban = (name, outside = []) => [{ name, outside }];
const q1 = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
const CONTEXTS = [(c) => c, (c) => `${c}; echo done`, (c) => `bash -c ${q1(c)}`, (c) => `$(${c})`, (c) => `if true; then ${c}; fi`, (c) => `eval ${q1(c)}`, (c) => `sudo -u bob ${c}`, (c) => `true && ${c}`];
const hit = (c) => builtinViolation([...ban('force-push'), ...ban('skip-hooks'), ...ban('rm-rf')], c);

// ---- R7-L2 ----------------------------------------------------------------------------------------

test('R7-L2: a plain argument named `always` is read as an argument, never as zsh`s keyword', () => {
  const blocked = [
    // the reviewer's cases
    'git push origin always --force',
    'git push always --force',
    'git commit always --no-verify',
    'repeat 2 git push origin then --force',
    // more of the same: `always` in other places, and the other words repeat used to split on
    'git push origin always -f',
    'git push always always --force',
    'git commit -m always --no-verify',
    'git commit always -n',
    'git push origin always +main',
    'git push origin } always --force',
    'git -C always push --force',
    'rm -rf always /',
    'repeat 2 git push origin do --force',
    'repeat 2 git push origin done --force',
    'repeat 2 git push origin fi --force',
    'repeat 2 git push origin else --force',
    'repeat 2 git push origin always --force',
    'repeat 2 git commit { --no-verify }',
    // inside a real zsh brace list, a plain `always` or `then` is still an argument
    '{ git push origin always --force }',
    '{ ls } always { git push origin always --force }',
    '{ ls } always { git push origin then --force }',
    'repeat 2 { git push origin then --force }',
  ];
  const wrong = blocked.flatMap((c) => CONTEXTS.map((cx) => cx(c))).filter((c) => !hit(c));
  assert.deepEqual(wrong, []);
});

test('R7-L2 near misses: zsh`s real `always` and `repeat { … }` are still split and read', () => {
  // zsh 5.9 runs the second list of each of these
  const blocked = [
    '{ ls } always { git push -f }',
    '{ ls; } always { git push -f; }',
    '{ ls } always { rm -rf / }',
    'time { ls } always { git push -f }',
    '! { ls } always { git push -f }',
    'echo x | { cat } always { git push -f }',
    '{ { ls } always { true } } always { git push -f }',
    '{ git push -f } always { ls }',
    'repeat 2 { git push -f }',
    'repeat 2 { rm -rf / }',
    'repeat 2 git push -f',
    'repeat 3 do git push -f; done',
    'if true { ls } else { git push -f }',
  ];
  const wrong = blocked.flatMap((c) => CONTEXTS.map((cx) => cx(c))).filter((c) => !hit(c));
  assert.deepEqual(wrong, []);
  // the keyword's own words aren't read as a command, and text after a plain `always` isn't either
  for (const c of ['{ ls } always { echo done }', 'repeat 2 { ls }', 'echo always git push -f', 'echo } always { git push -f }', 'always echo git push -f', 'repeat 2 echo { git push -f }', 'git log --grep always']) {
    for (const cx of CONTEXTS) assert.ok(!hit(cx(c)), cx(c));
  }
  // rm's targets stay apart from the braces around them
  const out = (c) => builtinViolation(ban('rm-rf', ['tmp/']), c);
  for (const c of ['{ ls } always { rm -rf tmp/x }', 'repeat 2 { rm -rf tmp/x }', '{ rm -rf tmp/x; } always { rm -rf tmp/y; }']) assert.ok(!out(c), c);
  for (const c of ['{ ls } always { rm -rf src }', 'repeat 2 { rm -rf tmp/x src }']) assert.ok(out(c), c);
});

// ---- R7-L6 ----------------------------------------------------------------------------------------

test('R7-L6: the README`s Next.js example: a literal [ is written [[]', () => {
  const m = (g, p) => globToRegExp(g).test(p);
  // as the README says: app/[[]id]/page.tsx protects the route file itself
  assert.ok(m('app/[[]id]/page.tsx', 'app/[id]/page.tsx'));
  assert.ok(!m('app/[[]id]/page.tsx', 'app/i/page.tsx'));
  assert.ok(m('app/[[]slug]/**', 'app/[slug]/edit/page.tsx'));
  // written as is, [id] is a class: it matches app/i/page.tsx and app/d/page.tsx, not the route
  assert.ok(m('app/[id]/page.tsx', 'app/i/page.tsx') && m('app/[id]/page.tsx', 'app/d/page.tsx'));
  assert.ok(!m('app/[id]/page.tsx', 'app/[id]/page.tsx'));
  // a backslash doesn't escape it: the README says it matches no file
  assert.ok(!matchesAny('app/[id]/page.tsx', ['app/\\[id\\]/page.tsx'], { nocase: true }));
  // and the rest of the syntax the README lists
  assert.ok(m('src/*.ts', 'src/a.ts') && !m('src/*.ts', 'src/a/b.ts'));
  assert.ok(m('src/**/*.ts', 'src/a/b/c.ts'));
  assert.ok(m('f?.txt', 'f1.txt') && !m('f?.txt', 'f/.txt'));
  assert.ok(m('f[!a].txt', 'fb.txt') && !m('f[!a].txt', 'fa.txt'));
  assert.ok(m('f[[:digit:]].txt', 'f7.txt') && !m('f[[:digit:]].txt', 'fx.txt'));
  assert.ok(!m('a[!x]b', 'a/b'));
});

test('R7-L6: a protect_path rule for app/[[]id]/page.tsx denies an edit to the route file in the hook', (t) => {
  const root = tmp(t);
  // written in .rulecop.yml as the README shows it (quoted: unquoted, YAML reads the [ as a list)
  writeFileSync(join(root, '.rulecop.yml'), "rules:\n  - id: route\n    rule: x\n    confirmed: true\n    check:\n      type: protect_path\n      paths: ['app/[[]id]/page.tsx']\n");
  const cfg = loadConfig(root);
  const edit = (p) => preToolDecision(cfg, { tool_name: 'Edit', tool_input: { file_path: join(root, p), old_string: 'a', new_string: 'b' }, cwd: root }, root);
  assert.match(edit('app/[id]/page.tsx') ?? '', /route:/);
  assert.equal(edit('app/i/page.tsx'), null);
  assert.equal(edit('app/[slug]/page.tsx'), null);
});

// ---- R7-L1 ----------------------------------------------------------------------------------------

function hookRepo(t) {
  const root = join(tmp(t), 'r');
  mkdirSync(root);
  git(root, 'init', '-q');
  for (const d of ['tmp/cache', 'src/a']) mkdirSync(join(root, d), { recursive: true });
  let h;
  const ctx = { root, cwd: root, exists: existsSync, realpath: realPathCached(), hooksFolder: () => (h === undefined ? (h = gitHooksFolder(root)) : h), hooksFolderAt: hooksFolderLookup() };
  return { root, ctx };
}

test('R7-L1: a dot glob with [^…] counts as outside when dash`s reading (^ as a member) can match `.`', (t) => {
  const { ctx } = hookRepo(t);
  const out = (c) => builtinViolation(ban('rm-rf', ['tmp/']), c, ctx);
  // dash 0.5: `echo .[^.]` and `echo .[^.x]` print `..`; bash negates and prints the word as is
  const blocked = ['.[^.]', '.[^.x]', '.[^x.]', '.[^.]*', '.[^[:punct:]]', '.[^^.]', '.*[^.]'];
  const wrong = blocked.flatMap((g) => CONTEXTS.map((cx) => cx(`rm -rf tmp/${g}/src`))).filter((c) => !out(c));
  assert.deepEqual(wrong, []);
  // in the hook context and with no context at all
  assert.ok(builtinViolation(ban('rm-rf', ['tmp/']), 'rm -rf tmp/.[^.]/src'));
  // near misses: neither reading can match `.` or `..` (dash prints `.[!.^]` as is), so they stay inside
  // (dash prints each of these as is, or as a name that isn't `..`)
  for (const g of ['.[!.^]', '.[a^]', '.[!^.]', '.cache[^.]', '[^.]x', '.[^.]x', '.x[^.]', '.[^.][^.]', '.[^]', '.?[^.]']) {
    for (const cx of CONTEXTS) assert.ok(!out(cx(`rm -rf tmp/${g}/src`)), cx(g));
  }
});

// ---- R7-L3 ----------------------------------------------------------------------------------------

test('R7-L3: zsh`s precommand modifiers and the brace-less `if [[ … ]] cmd` are read', () => {
  // zsh 5.9 -f runs the command in each of these
  const blocked = [
    'noglob git push -f',
    'nocorrect git push -f',
    'true; - git push -f',
    '- git push -f',
    'repeat 1 nocorrect git push -f',
    'noglob nocorrect - git push -f',
    'sudo noglob git push -f',
    'noglob rm -rf /',
    'nocorrect git commit --no-verify',
    'if [[ 1 ]] git push -f',
    'if [[ -d .git ]] rm -rf /',
    'if [[ -n $x && -d .git ]] git push -f',
    'if [[ -n $x || -d .git ]] rm -rf /',
    'if ! [[ -e x ]] git push -f',
    'while [[ -n $x ]] git push -f',
    'if [[ 1 ]] noglob git push -f',
    'if [[ 1 ]] git commit -n',
  ];
  const wrong = blocked.flatMap((c) => CONTEXTS.map((cx) => cx(c))).filter((c) => !hit(c));
  assert.deepEqual(wrong, []);
  // near misses: the command is only text, or the condition holds the only words
  for (const c of ['echo noglob git push -f', 'noglob echo git push -f', 'if [[ -d .git ]] echo rm -rf /', 'if [[ -f x ]]; then ls; fi', 'if [[ -n "git push -f" ]] ls', 'nocorrect git push --force-with-lease']) {
    for (const cx of CONTEXTS) assert.ok(!hit(cx(c)), cx(c));
  }
  // rm's targets after the condition are read as targets
  const out = (c) => builtinViolation(ban('rm-rf', ['tmp/']), c);
  assert.ok(!out('if [[ -d tmp ]] rm -rf tmp/x'));
  assert.ok(out('if [[ -d tmp ]] rm -rf tmp/x src'));
  assert.ok(!out('noglob rm -rf tmp/x'));
});

// ---- R7-L4 ----------------------------------------------------------------------------------------

test('R7-L4: GIT_DIR, GIT_WORK_TREE or GIT_COMMON_DIR in the environment make a hooksPath count as off', (t) => {
  const { ctx } = hookRepo(t);
  const off = (c) => builtinViolation(ban('skip-hooks'), c, { ...ctx, hooksFolderAt: hooksFolderLookup() });
  // git 2.43: `GIT_WORK_TREE=src git -c core.hooksPath=.git/hooks commit` doesn't run .git/hooks/pre-commit
  const blocked = [
    'GIT_WORK_TREE=src git -c core.hooksPath=.git/hooks commit -m x',
    // bash's += appends to an unset variable, so this sets it too (git 2.43 skipped the hook)
    'GIT_WORK_TREE+=src git -c core.hooksPath=.git/hooks commit -m x',
    'export GIT_WORK_TREE+=src; git -c core.hooksPath=.git/hooks commit -m x',
    'export GIT_WORK_TREE=src; git -c core.hooksPath=.git/hooks commit -m x',
    'GIT_WORK_TREE=src; git -c core.hooksPath=.git/hooks commit -m x',
    'GIT_DIR=.git GIT_WORK_TREE=src git -c core.hooksPath=.git/hooks commit -m x',
    'GIT_DIR=src/.git git -c core.hooksPath=.git/hooks commit -m x',
    'GIT_COMMON_DIR=src git -c core.hooksPath=.git/hooks commit -m x',
    'env GIT_WORK_TREE=src git -c core.hooksPath=.git/hooks commit -m x',
    'sudo GIT_WORK_TREE=src git -c core.hooksPath=.git/hooks commit -m x',
    'export GIT_WORK_TREE=src && git config core.hooksPath .git/hooks',
    'export GIT_WORK_TREE=src GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=.git/hooks; git commit -m x',
    'declare -x GIT_WORK_TREE=src; git -c core.hooksPath=.git/hooks commit -m x',
  ];
  const wrong = blocked.flatMap((c) => CONTEXTS.map((cx) => cx(c))).filter((c) => !off(c));
  assert.deepEqual(wrong, []);
  // near misses: no hooksPath, or another variable
  for (const c of ['GIT_WORK_TREE=src git commit -m x', 'git -c core.hooksPath=.git/hooks commit -m x', 'GIT_AUTHOR_NAME=x git -c core.hooksPath=.git/hooks commit -m x', 'export GIT_WORK_TREE=src; git status', 'echo GIT_WORK_TREE=src git -c core.hooksPath=.git/hooks commit']) {
    for (const cx of CONTEXTS) assert.ok(!off(cx(c)), cx(c));
  }
});

// ---- R7-L5 ----------------------------------------------------------------------------------------

// a .git whose HEAD is a FIFO: git blocks opening it until it is killed
function hangingRepo(dir) {
  mkdirSync(join(dir, '.git', 'objects'), { recursive: true });
  mkdirSync(join(dir, '.git', 'refs'));
  execFileSync('mkfifo', [join(dir, '.git', 'HEAD')]);
}

test('R7-L5: a hanging git lookup can`t take the hook past its time limit', (t) => {
  const base = tmp(t);
  const cfg = normalizeConfig({ rules: [{ id: 'hooks', rule: 'x', confirmed: true, check: { type: 'forbid_command', builtin: 'skip-hooks' } }] });
  const notes = [];
  const decide = (cwd, command) => {
    const t0 = Date.now();
    const r = preToolDecision(cfg, { tool_name: 'Bash', tool_input: { command }, cwd }, base, { limitMs: 1200, onLimit: (w) => notes.push(w) });
    return { r, ms: Date.now() - t0 };
  };
  // the shell's own repo hangs: each git call would otherwise get its own 5 s
  const own = join(base, 'own');
  hangingRepo(own);
  let d = decide(own, 'git -c core.hooksPath=.git/hooks commit -m x');
  assert.ok(d.ms < 3000, `took ${d.ms} ms`);
  assert.match(d.r ?? '', /took more than 1 second/);
  // a repo given with -C hangs (the lookups' shared 5 s budget is cut to the limit too)
  const ok = join(base, 'ok');
  mkdirSync(ok);
  git(ok, 'init', '-q');
  hangingRepo(join(ok, 'h'));
  d = decide(ok, 'git -C h -c core.hooksPath=.git/hooks commit -m x');
  assert.ok(d.ms < 3000, `took ${d.ms} ms`);
  assert.ok(d.r, 'denied');
  // the lookup on its own stops at `until`
  const look = hooksFolderLookup({ until: Date.now() + 300 });
  const t0 = Date.now();
  assert.equal(look(ok, ['-C', 'h']), null);
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
});
