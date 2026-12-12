// Tests for the round-8 review fixes (rulecop.review8.md). R8-L1: variables set in front of a
// command that runs a script (`bash -c`, `sh -c`, `su -c`, `eval`, a heredoc fed to a shell,
// `find -exec`) reach the commands in it, as the shell passes them on; and `readonly` / `local`
// assignments are read like `export`. Each skipping form was run with bash 5.2 and git 2.43: git
// made the commit and the repo's .git/hooks/pre-commit didn't run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { builtinViolation } from '../src/bans.js';
import { realPathCached } from '../src/hooks.js';
import { gitHooksFolder, hooksFolderLookup } from '../src/git.js';
import { tmp, git } from './review/helpers.js';

const ban = (name) => [{ name, outside: [] }];
const q1 = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
const CONTEXTS = [(c) => c, (c) => `${c}; echo done`, (c) => `bash -c ${q1(c)}`, (c) => `$(${c})`, (c) => `if true; then ${c}; fi`, (c) => `eval ${q1(c)}`, (c) => `sudo -u bob ${c}`, (c) => `true && ${c}`];

function hookCtx(t) {
  const root = join(tmp(t), 'r');
  mkdirSync(join(root, 'src'), { recursive: true });
  git(root, 'init', '-q');
  let h;
  return { root, cwd: root, exists: existsSync, realpath: realPathCached(), hooksFolder: () => (h === undefined ? (h = gitHooksFolder(root)) : h), hooksFolderAt: hooksFolderLookup() };
}

test('R8-L1: assignments in front of bash -c, sh -c, su -c, eval and a fed heredoc reach the commands they run', (t) => {
  const ctx = hookCtx(t);
  const modes = { hook: (c) => builtinViolation(ban('skip-hooks'), c, { ...ctx, hooksFolderAt: hooksFolderLookup() }), lib: (c) => builtinViolation(ban('skip-hooks'), c) };
  const blocked = {
    both: [
      "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null bash -c 'git commit -m x'",
      "HUSKY=0 bash -c 'git commit -m x'",
      "HUSKY=0 sh -c 'git commit -m x'",
      "HUSKY=0 su -c 'git commit -m x'",
      "HUSKY=0 eval 'git commit -m x'",
      "LEFTHOOK=0 bash -lc 'cd . ; true; git commit -m x'",
      "SKIP=lint bash -c 'bash -c \"git commit -m x\"'",
      'HUSKY=0 bash <<EOF\ngit commit -m x\nEOF',
      "HUSKY=0 find . -maxdepth 0 -exec git commit -m x ';'",
      "HUSKY=0 sudo bash -c 'git commit -m x'",
      "env HUSKY=0 bash -c 'git commit -m x'",
    ],
    // a relative hooksPath read from another work tree: only the hook knows the repo's folder
    hook: [
      "GIT_WORK_TREE=src bash -c 'git -c core.hooksPath=.git/hooks commit -m x'",
      "GIT_DIR=.git GIT_WORK_TREE=src eval 'git -c core.hooksPath=.git/hooks commit -m x'",
      'readonly GIT_WORK_TREE=src; export GIT_WORK_TREE; git -c core.hooksPath=.git/hooks commit -m x',
      'f() { local GIT_WORK_TREE=src; export GIT_WORK_TREE; git -c core.hooksPath=.git/hooks commit -m x; }; f',
    ],
  };
  const wrong = [];
  for (const [mode, off] of Object.entries(modes)) {
    for (const c of [...blocked.both, ...(mode === 'hook' ? blocked.hook : [])]) for (const cx of CONTEXTS) if (!off(cx(c))) wrong.push(`${mode}: allowed ${cx(c)}`);
    // near misses: the variable doesn't turn hooks off, the script doesn't run git, or the
    // assignment belongs to another command in the line
    for (const c of ["HUSKY=1 bash -c 'git commit -m x'", "X=1 bash -c 'git commit -m x'", "HUSKY=0 bash -c 'echo git commit'", "HUSKY=0 bash -c 'true'; git commit -m x", "HUSKY=0 bash -c 'X=1'; git commit -m x", "GIT_WORK_TREE=src bash -c 'git status'", 'readonly X=1; git -c core.hooksPath=.git/hooks commit -m x']) {
      for (const cx of CONTEXTS) if (off(cx(c))) wrong.push(`${mode}: blocked ${cx(c)}`);
    }
  }
  assert.deepEqual(wrong, []);
});
