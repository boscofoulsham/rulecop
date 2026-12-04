// Tests for the round-7 review fixes (rulecop.review7.md): R7-L2, a plain argument named `always`
// (or `then` after `repeat N`) no longer splits the command, and R7-L6, the README's glob example
// for a Next.js route. Each zsh form below was run with zsh 5.9 (`zsh -f -c`) to see what it does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { builtinViolation } from '../src/bans.js';
import { globToRegExp, matchesAny } from '../src/glob.js';
import { loadConfig } from '../src/config.js';
import { writeFileSync } from 'node:fs';
import { preToolDecision } from '../src/hooks.js';
import { join } from 'node:path';
import { tmp } from './review/helpers.js';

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
