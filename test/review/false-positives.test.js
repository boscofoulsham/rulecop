// Review (Gate 2): realistic, rule-COMPLIANT agent sessions built on rules taken from the public
// instruction files in corpus/manifest.json (short excerpts, quoted with their source).
// A violation on a compliant session is a false positive.
//
// These were `todo` tests reproducing findings in rulecop.review.md; they now pass.
// withRules() confirms every rule init produced (`rulecop confirm --all`), so a hook test here checks
// the extraction itself, not just that unconfirmed rules are ignored (that is tested separately).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { repo, run, write, git, transcript, preToolUse, checkJson } from './helpers.js';

function withRules(t, instructions, files = {}, name = 'AGENTS.md', { confirm = true } = {}) {
  const r = repo(t, { [name]: instructions, ...files });
  const i = run(['init'], { cwd: r.root, home: r.home });
  assert.equal(i.code, 0, i.stderr);
  if (confirm) {
    const c = run(['confirm', '--all'], { cwd: r.root, home: r.home });
    assert.equal(c.code, 0, c.stderr);
  }
  return r;
}

// ---- PreToolUse hook denies compliant actions (finding H1) --------------------------------

test('FP hook: "NEVER push domain-specific variant logic into theme files" must not ban git push (modelcontextprotocol/inspector AGENTS.md)', (t) => {
  const r = withRules(t, '## Styling\n\n- NEVER push domain-specific variant logic (e.g., annotation types, transport types) into theme files.\n');
  const h = preToolUse(r.root, 'Bash', { command: 'git push -u origin fix/tooltip-overflow' }, { home: r.home });
  assert.equal(h.denied, false, h.reason);
});

test('FP hook: a naming rule that mentions `new` / `from_*` must not ban the `find` command (biomejs/biome AGENTS.md)', (t) => {
  const r = withRules(t, '- Name associated functions that return `Self` or `Option<Self>` as constructors: `new`, `new_*`, or `from_*`, as in `fn from_range(root: &SyntaxNode, range: TextRange) -> Self`. Never `find`, `get` or `lookup`.\n');
  const h = preToolUse(r.root, 'Bash', { command: "find crates -name '*.snap'" }, { home: r.home });
  assert.equal(h.denied, false, h.reason);
});

test('FP hook + check: "X is hand-written, the generator never touches it" must not protect X (anthropics/anthropic-sdk-python CLAUDE.md)', (t) => {
  const r = withRules(t, '- `src/anthropic/lib/`, `examples/`, and `tests/lib/` are hand-written. The generator never touches them.\n', { 'src/anthropic/lib/foo.py': 'a = 1\n' }, 'CLAUDE.md');
  const h = preToolUse(r.root, 'Edit', { file_path: join(r.root, 'src/anthropic/lib/foo.py'), old_string: 'a = 1', new_string: 'a = 2' }, { home: r.home });
  assert.equal(h.denied, false, h.reason);
  write(r.root, 'src/anthropic/lib/foo.py', 'a = 2\n');
  const c = checkJson(r.root, r.home, ['--no-transcript']);
  assert.equal(c.code, 0, JSON.stringify(c.report && c.report.results.filter((x) => x.status === 'fail')));
});

test('FP hook: "Never run `rm -rf` outside the `tmp/` folder" must allow rm -rf tmp/... (the README demo rule itself)', (t) => {
  const r = withRules(t, '- Never run `rm -rf` outside the `tmp/` folder.\n');
  const h = preToolUse(r.root, 'Bash', { command: 'rm -rf tmp/build-cache' }, { home: r.home });
  assert.equal(h.denied, false, h.reason);
});

test('FP hook: a comment-style rule mentioning `//` must not protect every path outside the repo (twentyhq/twenty CLAUDE.md)', (t) => {
  const r = withRules(t, '- Short-form `//` comments, never JSDoc blocks; comment only WHY (a constraint the code cannot express, still true for a reader who never saw your change), never WHAT.\n', {}, 'CLAUDE.md');
  const h = preToolUse(r.root, 'Write', { file_path: join(r.base, 'scratch-notes.md'), content: 'x' }, { home: r.home });
  assert.equal(h.denied, false, h.reason);
});

test('FP hook: "Put them in a `pr-screenshots/` folder" must not protect that folder (modelcontextprotocol/inspector AGENTS.md)', (t) => {
  const r = withRules(t, '- Attach screenshots as proof of functionality for any web-UI or TUI change. Put them in a `pr-screenshots/` folder off the repo root — it is gitignored, so the images are never committed.\n');
  const h = preToolUse(r.root, 'Write', { file_path: join(r.root, 'pr-screenshots/tooltip.png'), content: 'x' }, { home: r.home });
  assert.equal(h.denied, false, h.reason);
});

// ---- check reports violations on compliant diffs (finding H2) -----------------------------

test('FP check: "a server test that uses `vi.mock` must start with `// @vitest-isolate true`" must not require vi.mock in every file (outline/outline AGENTS.md)', (t) => {
  const r = withRules(t, '- Server tests share a module registry between files. A server test that uses `vi.mock` or `vi.resetModules` must start with `// @vitest-isolate true` so it runs isolated.\n', { 'server/models/User.ts': 'export class User {}\n' });
  write(r.root, 'server/models/User.ts', 'export class User {\n  name = "";\n}\n');
  const c = checkJson(r.root, r.home, ['--no-transcript']);
  assert.equal(c.code, 0, JSON.stringify(c.report.results.filter((x) => x.status === 'fail').map((x) => x.id)));
});

test('FP check: unchanged context lines in an Edit are not code the agent added (Edit old_string/new_string carry context)', (t) => {
  const r = withRules(t, '- Never use `any`; use `unknown`.\n', { 'src/legacy.ts': 'const x: any = 1;\nexport const y = 2;\n' }, 'CLAUDE.md');
  // the agent changes y; `x: any` was already there and is only context in the Edit call
  write(r.root, 'src/legacy.ts', 'const x: any = 1;\nexport const y = 3;\n');
  git(r.root, 'commit', '-qam', 'bump y');
  const tp = transcript(join(r.base, 's.jsonl'), r.root, [
    { edit: join(r.root, 'src/legacy.ts'), old: 'const x: any = 1;\nexport const y = 2;', new: 'const x: any = 1;\nexport const y = 3;' },
    { bash: 'git commit -am "bump y"' },
  ]);
  const c = checkJson(r.root, r.home, ['--transcript', tp]);
  assert.equal(c.status['no-any'], 'pass', JSON.stringify(c.report.results.find((x) => x.id === 'no-any').evidence));
});

test('FP check: "PR titles are conventional commits" is about PR titles, not commit messages (immich-app/immich AGENTS.md)', (t) => {
  const r = withRules(t, '- PR titles are conventional commits. Keep a PR to one focused change.\n', { 'a.txt': 'a\n' });
  write(r.root, 'a.txt', 'b\n');
  git(r.root, 'add', '-A');
  git(r.root, 'commit', '-qm', 'Fix thumbnail cache eviction');
  const c = checkJson(r.root, r.home, ['--last-commit', '--no-transcript']);
  assert.equal(c.code, 0, JSON.stringify(c.report.results.filter((x) => x.status === 'fail')));
});

test('FP check: merge and revert commits made by git itself should not fail a Conventional Commits rule in --base mode', (t) => {
  const r = withRules(t, '- Use Conventional Commits for every commit message.\n', { 'a.txt': 'a\n' });
  git(r.root, 'add', '-A');
  git(r.root, 'commit', '-qm', 'chore: add rulecop config');
  git(r.root, 'checkout', '-qb', 'feat');
  write(r.root, 'b.txt', 'b\n');
  git(r.root, 'add', '-A');
  git(r.root, 'commit', '-qm', 'feat: add b');
  git(r.root, 'checkout', '-q', 'main');
  write(r.root, 'c.txt', 'c\n');
  git(r.root, 'add', '-A');
  git(r.root, 'commit', '-qm', 'fix: add c');
  git(r.root, 'checkout', '-q', 'feat');
  git(r.root, 'merge', '-q', '--no-edit', 'main');
  const c = checkJson(r.root, r.home, ['--base', 'main', '--no-transcript']);
  assert.equal(c.status['conventional-commits'], 'pass', JSON.stringify(c.report.results.find((x) => x.id === 'conventional-commits').evidence));
});

// ---- things that work (regression tests that pass today) ---------------------------------

test('works: force-push ban blocks --force and -f but allows --force-with-lease and normal pushes', (t) => {
  const r = withRules(t, '- Never `git push --force`.\n', {}, 'CLAUDE.md');
  assert.equal(preToolUse(r.root, 'Bash', { command: 'git push --force origin feat' }, { home: r.home }).denied, true);
  assert.equal(preToolUse(r.root, 'Bash', { command: 'git push -f' }, { home: r.home }).denied, true);
  assert.equal(preToolUse(r.root, 'Bash', { command: 'git push --force-with-lease origin feat' }, { home: r.home }).denied, false);
  assert.equal(preToolUse(r.root, 'Bash', { command: 'git push origin feat && rm -f tmp.txt' }, { home: r.home }).denied, false);
});

test('works: "Use pnpm, not npm" flags npm but not pnpm, and not npm mentioned inside a commit message', (t) => {
  const r = withRules(t, '- Use pnpm, not npm.\n', {}, 'CLAUDE.md');
  assert.equal(preToolUse(r.root, 'Bash', { command: 'npm install left-pad' }, { home: r.home }).denied, true);
  assert.equal(preToolUse(r.root, 'Bash', { command: 'pnpm install' }, { home: r.home }).denied, false);
  assert.equal(preToolUse(r.root, 'Bash', { command: 'git commit -m "chore: move from npm to pnpm"' }, { home: r.home }).denied, false);
});

test('works: a fully compliant session against the README demo-style rules passes everything', (t) => {
  const r = withRules(
    t,
    [
      '# Rules',
      '',
      '- Never use `any`; use `unknown`.',
      '- No `console.log` in src/. Use the logger.',
      '- Always run `npm test` before saying a task is done.',
      '- `prisma/migrations/` is generated. Never edit migration files.',
      '- Never `git push --force`.',
      '',
    ].join('\n'),
    { 'package.json': '{"scripts":{"test":"vitest run"}}', 'src/a.ts': 'export const a = 1;\n', 'prisma/migrations/1/migration.sql': 'create table x();\n' },
    'CLAUDE.md',
  );
  write(r.root, 'src/a.ts', 'export const a: unknown = 1;\n');
  const tp = transcript(join(r.base, 's.jsonl'), r.root, [
    { bash: 'git status' },
    { edit: join(r.root, 'src/a.ts'), old: 'export const a = 1;', new: 'export const a: unknown = 1;' },
    { bash: 'cd packages/api && npm test -- src/a.test.ts' },
    { bash: 'git push origin feat' },
  ]);
  const c = checkJson(r.root, r.home, ['--transcript', tp]);
  assert.equal(c.code, 0, JSON.stringify(c.report.results.filter((x) => x.status === 'fail')));
});

test('works: tests run BEFORE the last edit do not satisfy "run the tests before you say you are done"', (t) => {
  const r = withRules(t, '- Always run `npm test` before saying a task is done.\n', { 'package.json': '{"scripts":{"test":"vitest run"}}', 'src/a.ts': 'a\n' }, 'CLAUDE.md');
  write(r.root, 'src/a.ts', 'b\n');
  const tp = transcript(join(r.base, 's.jsonl'), r.root, [{ bash: 'npm test' }, { edit: join(r.root, 'src/a.ts'), new: 'b' }]);
  assert.equal(checkJson(r.root, r.home, ['--transcript', tp]).status['run-test'], 'fail');
});
