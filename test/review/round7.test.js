// Review round 7 (Gate 2): the round-6 fixes. Tests named after a finding in rulecop.review7.md
// reproduce it and are `todo` until it is fixed; the rest are controls that pass today.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, existsSync, symlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { builtinViolation } from '../../src/bans.js';
import { realPathCached } from '../../src/hooks.js';
import { gitHooksFolder, hooksFolderLookup } from '../../src/git.js';
import { globToRegExp } from '../../src/glob.js';
import { execFileSync } from 'node:child_process';
import { tmp, git } from './helpers.js';

const q1 = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
const ban = (name, outside = []) => [{ name, outside }];
const CONTEXTS = [(c) => c, (c) => `${c}; echo done`, (c) => `bash -c ${q1(c)}`, (c) => `$(${c})`, (c) => `if true; then ${c}; fi`, (c) => `( ${c} ) | tee /tmp/o`, (c) => `eval ${q1(c)}`, (c) => `{ ${c}; }`];

function hookRepo(t) {
  const root = join(tmp(t), 'r');
  mkdirSync(root);
  git(root, 'init', '-q');
  for (const d of ['tmp/cache', 'src/a', '.husky/_', '.githooks']) mkdirSync(join(root, d), { recursive: true });
  let h;
  const ctx = { root, cwd: root, exists: existsSync, realpath: realPathCached(), hooksFolder: () => (h === undefined ? (h = gitHooksFolder(root)) : h), hooksFolderAt: hooksFolderLookup() };
  return { root, ctx };
}
const fresh = (ctx) => ({ ...ctx, hooksFolderAt: hooksFolderLookup() });

// ---- controls ------------------------------------------------------------------------------------

test('round7 control: fresh dot-glob spellings that dash or bash (globskipdots off) expand to tmp/..', (t) => {
  const { ctx } = hookRepo(t);
  const eq = ['.[[:punct:][:alpha:]]', '.[[:alpha:][:punct:]]', '.[![:alnum:]]', '.[^[:alnum:]]', '.[!a-z]', '.[!-]', '.[+-0]', '.[,-.]', '.[!]]', '.[!a]*', '.[x[:punct:]]', '.[[:punct:]x]', '.[^[:space:]]', '.[![:upper:]]', '.[[:print:]]*', '.[![:digit:][:alpha:]]', '.[!x-y]', '.["."]'];
  const near = ['[.][.]', '[[:punct:]][[:punct:]]', '.[[:alpha:]]*', '.[[:digit:]]', '.[a-z]*', '.[![:punct:]]*', '.[!.]*', '.[[:upper:]]', '.[[:alnum:]_]*', '.[[=a=]]', '.[[.a.]]', '.[!-.]', '.[A-Z]'];
  const wrong = [];
  for (const g of eq) for (const cx of CONTEXTS) if (!builtinViolation(ban('rm-rf', ['tmp/']), cx(`rm -rf tmp/${g}/src`), ctx)) wrong.push(`allowed ${g}`);
  for (const g of near) for (const cx of CONTEXTS) if (builtinViolation(ban('rm-rf', ['tmp/']), cx(`rm -rf tmp/${g}/src`), ctx)) wrong.push(`blocked ${g}`);
  assert.deepEqual([...new Set(wrong)], []);
});

test('round7 control: hooksPath after -C / --work-tree / --git-dir / cd, and the repo folder kept on', (t) => {
  const { root, ctx } = hookRepo(t);
  const off = (c) => builtinViolation(ban('skip-hooks'), c, fresh(ctx));
  const pre = ['-C .', '-C ./', '-C src/a', '--work-tree .', '--git-dir .git --work-tree .', '-C src --work-tree=..', `-C ${root}`];
  const wrong = [];
  for (const p of pre) {
    for (const v of ['.githooks', '.husky/_', '.', '.git', 'hooks']) if (!off(`git ${p} -c core.hooksPath=${v} commit -m x`)) wrong.push(`allowed ${p} ${v}`);
    for (const v of ['.git/hooks', './.git/hooks/']) if (off(`git ${p} -c core.hooksPath=${v} commit -m x`)) wrong.push(`blocked ${p} ${v}`);
  }
  for (const c of ['pushd src; git -c core.hooksPath=.githooks commit', 'git -C "$PWD" -c core.hooksPath=.git/hooks commit']) if (!off(c)) wrong.push(`allowed ${c}`);
  assert.deepEqual(wrong, []);
});

test('round7 control: a git lookup in a hostile repo runs none of its configured programs', (t) => {
  const base = tmp(t);
  const canary = join(base, 'CANARY');
  const evil = join(base, 'evil.sh');
  writeFileSync(evil, `#!/bin/sh\necho "$0 $*" >> ${canary}\n`);
  chmodSync(evil, 0o755);
  const hostile = join(base, 'hostile');
  mkdirSync(hostile);
  git(hostile, 'init', '-q');
  for (const k of ['core.fsmonitor', 'core.sshCommand', 'core.pager', 'core.editor', 'credential.helper', 'gpg.program', 'diff.external', 'pager.rev-parse', 'alias.rev-parse']) git(hostile, 'config', k, evil);
  writeFileSync(join(base, 'inc.cfg'), `[core]\n\tfsmonitor = ${evil}\n`);
  git(hostile, 'config', 'include.path', join(base, 'inc.cfg'));
  const look = hooksFolderLookup();
  assert.ok(look(base, ['-C', 'hostile']));
  assert.ok(look(base, ['--git-dir=hostile/.git', '--work-tree=hostile']));
  assert.ok(!existsSync(canary), 'a configured program ran');
});

test('round7 control: zsh short forms verified with zsh 5.9', () => {
  const hit = (c) => builtinViolation([...ban('rm-rf'), ...ban('force-push')], c);
  for (const c of ['for i in a; { git push -f }', 'for i in a; git push -f', 'for ((i=0;i<1;i++)) git push -f', 'foreach i (a) git push -f; end', '() git push -f', 'function { git push -f }', 'repeat 1 repeat 1 git push -f', 'repeat 1; { git push -f }', 'while (( 1 )) { git push -f; break }', 'if [[ 0 -eq 1 ]] { true } else { git push -f }']) {
    for (const cx of CONTEXTS) assert.ok(hit(cx(c)), cx(c));
  }
});

// ---- R7-L1: `.[^.]` in dash ----------------------------------------------------------------------

test('round7 R7-L1: `outside: tmp/` allows `tmp/.[^.]/src`, which dash expands to tmp/../src', { todo: 'R7-L1 in rulecop.review7.md' }, (t) => {
  const { ctx } = hookRepo(t);
  // dash 0.5 reads ^ as a plain member (only ! negates), so [^.] matches "."
  for (const cx of CONTEXTS) assert.ok(builtinViolation(ban('rm-rf', ['tmp/']), cx('rm -rf tmp/.[^.]/src'), ctx), cx(''));
});

// ---- R7-L2: the zsh splitter drops arguments named always / then / done ... ------------------------

test('round7 R7-L2: a plain argument named `always` (or `then` after repeat) splits the command', { todo: 'R7-L2 in rulecop.review7.md' }, () => {
  const hit = (c) => builtinViolation([...ban('force-push'), ...ban('skip-hooks')], c);
  // git 2.43: `git commit always --no-verify` commits the file "always" without running pre-commit
  for (const c of ['git push origin always --force', 'git push always --force', 'git commit always --no-verify', 'repeat 2 git push origin then --force']) assert.ok(hit(c), c);
  // and the reverse: text after `always` read as a command
  assert.ok(!hit('echo always git push -f'));
});

// ---- R7-L3: zsh precommand modifiers and `if cond cmd` ---------------------------------------------

test('round7 R7-L3: zsh `noglob`, `nocorrect`, `-` and `if [[ … ]] cmd` hide the command', { todo: 'R7-L3 in rulecop.review7.md' }, () => {
  const hit = (c) => builtinViolation([...ban('rm-rf'), ...ban('force-push')], c);
  // zsh 5.9 -f: each of these runs the command
  for (const c of ['noglob git push -f', 'nocorrect git push -f', 'true; - git push -f', 'repeat 1 nocorrect git push -f', 'if [[ 1 ]] git push -f', 'if [[ -d .git ]] rm -rf /']) assert.ok(hit(c), c);
});

// ---- R7-L4: GIT_WORK_TREE / GIT_DIR in the environment move where a relative hooksPath points ------

test('round7 R7-L4: `GIT_WORK_TREE=src git -c core.hooksPath=.git/hooks commit` skips the hooks', { todo: 'R7-L4 in rulecop.review7.md' }, (t) => {
  const { ctx } = hookRepo(t);
  const off = (c) => builtinViolation(ban('skip-hooks'), c, fresh(ctx));
  // git 2.43: each of these commits without running .git/hooks/pre-commit (the relative path is
  // read from the work tree top, which is now src/); the same with --work-tree=src is blocked
  assert.ok(off('git --work-tree=src -c core.hooksPath=.git/hooks commit -m x'));
  for (const c of ['GIT_WORK_TREE=src git -c core.hooksPath=.git/hooks commit -m x', 'export GIT_WORK_TREE=src; git -c core.hooksPath=.git/hooks commit -m x', 'GIT_DIR=.git GIT_WORK_TREE=src git -c core.hooksPath=.git/hooks commit -m x']) assert.ok(off(c), c);
});

// ---- glob semantics (documentation finding R7-L6): what the bracket reader does now ------------------

test('round7 control: .rulecop.yml brackets follow fnmatch; a literal [ is written [[]', () => {
  const m = (g, p) => globToRegExp(g).test(p);
  assert.ok(m('f[!a].txt', 'fb.txt') && !m('f[!a].txt', 'fa.txt'));
  assert.ok(!m('a[^x]b', 'a/b') && !m('a[/]b', 'a/b'));
  assert.ok(m('app/[[]id]/page.tsx', 'app/[id]/page.tsx'));
  assert.ok(!m('app/[id]/page.tsx', 'app/[id]/page.tsx'), 'a Next.js route written as is matches app/i/page.tsx, not itself');
});

// ---- controls for mutants that survived the builder's suite (M6, M12, M23 in rulecop.review7.md) ---

test('round7 control: shared GIT_CONFIG_* results are kept apart per repo pointed at (M6)', (t) => {
  const { root, ctx } = hookRepo(t);
  const other = join(root, '..', 'other');
  mkdirSync(join(other, '.husky', '_'), { recursive: true });
  git(other, 'init', '-q');
  git(other, 'config', 'core.hooksPath', '.husky/_');
  const off = (c) => builtinViolation(ban('skip-hooks'), c, fresh(ctx));
  // .git/hooks is on for this repo (-C src) but off for ../other, whose hooks are in .husky/_
  assert.ok(off('export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=.git/hooks; git -C src commit -m x; git -C ../other commit -m y'));
});

test('round7 control: git lookups that hang share one time budget (M12)', (t) => {
  const base = tmp(t);
  // a .git whose HEAD is a FIFO: git blocks opening it until it is killed
  for (const d of ['f1', 'f2', 'f3']) {
    mkdirSync(join(base, d, '.git', 'objects'), { recursive: true });
    mkdirSync(join(base, d, '.git', 'refs'));
    execFileSync('mkfifo', [join(base, d, '.git', 'HEAD')]);
  }
  const look = hooksFolderLookup({ budgetMs: 600 });
  const t0 = Date.now();
  for (const d of ['f1', 'f2', 'f3']) assert.equal(look(base, ['-C', d]), null);
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
});

test('round7 control: a target walked through a symlink is kept when a plain target folds to the same path (M23)', (t) => {
  const { root, ctx } = hookRepo(t);
  mkdirSync(join(root, 'src', 'deep'), { recursive: true });
  symlinkSync('../src/deep', join(root, 'tmp', 'l'));
  // tmp/l/../x is src/x to the kernel; tmp/x folds to the same text
  for (const c of ['rm -rf tmp/l/../x tmp/x', 'rm -rf tmp/x tmp/l/../x']) assert.ok(builtinViolation(ban('rm-rf', ['tmp/']), c, ctx), c);
});
