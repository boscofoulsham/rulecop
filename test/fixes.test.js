// Tests for the fixes made after the independent review (rulecop.review.md): rule confirmation,
// the 13 compliant actions the hook used to deny, added-lines-only scanning, LLM proposal checks,
// backups outside the repo, and the smaller findings. Rule texts are short excerpts from the public
// instruction files listed in corpus/manifest.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, existsSync, statSync, mkdirSync, symlinkSync, readdirSync, writeFileSync } from 'node:fs';
import { spawnSync, execFileSync } from 'node:child_process';
import { repo, run, write, git, transcript, preToolUse, checkJson, BIN } from './review/helpers.js';
import { unquoteGitPath, parseUnifiedDiff } from '../src/git.js';
import { addedLines } from '../src/checks.js';
import { hasNestedQuantifier, proposalProblem, timedTest } from '../src/regex-safety.js';
import { extractRules, imperativeNoEdit } from '../src/extract.js';
import { judgeRules, MIN_QUOTE } from '../src/llm.js';

function init(t, instructions, files = {}, name = 'AGENTS.md') {
  const r = repo(t, { [name]: instructions, ...files });
  const i = run(['init'], { cwd: r.root, home: r.home });
  assert.equal(i.code, 0, i.stderr);
  return r;
}

const yml = (r) => readFileSync(join(r.root, '.rulecop.yml'), 'utf8');

function checksFor(text) {
  return extractRules([{ name: 'AGENTS.md', text }], '/nonexistent').rules.filter((x) => x.check).map((x) => x.check);
}

// ---- H1: hooks enforce confirmed rules only ------------------------------------------

test('confirm: init confirms nothing, so the hooks allow everything until a person confirms a rule', (t) => {
  const r = init(t, '# Rules\n\n- Never `git push --force`.\n- `prisma/migrations/` is generated. Never edit migration files.\n', {}, 'CLAUDE.md');
  assert.doesNotMatch(yml(r), /^ +confirmed: true/m);
  assert.match(run(['init', '--force'], { cwd: r.root, home: r.home }).stdout, /Hooks enforce nothing until you confirm rules/);
  assert.equal(preToolUse(r.root, 'Bash', { command: 'git push --force' }, { home: r.home }).denied, false);

  const list = run(['confirm'], { cwd: r.root, home: r.home });
  assert.equal(list.code, 0);
  assert.match(list.stdout, /2 rules the hooks could enforce, 0 confirmed/);
  assert.match(list.stdout, /no-force-push[\s\S]*hooks: blocks git push with --force or -f/);
  assert.match(list.stdout, /hooks: blocks edits matching prisma\/migrations\/\*\*/);
  assert.equal(preToolUse(r.root, 'Bash', { command: 'git push --force' }, { home: r.home }).denied, false, 'listing confirms nothing');

  const before = yml(r);
  const c = run(['confirm', 'no-force-push'], { cwd: r.root, home: r.home });
  assert.equal(c.code, 0, c.stderr);
  const after = yml(r);
  assert.match(after, /- id: no-force-push\n {4}rule: [^\n]+\n {4}source: [^\n]+\n {4}confirmed: true\n/);
  assert.equal(after.replace('    confirmed: true\n', ''), before, 'nothing else in the file changes (comments included)');
  assert.equal(preToolUse(r.root, 'Bash', { command: 'git push --force' }, { home: r.home }).denied, true);
  assert.equal(preToolUse(r.root, 'Write', { file_path: join(r.root, 'prisma/migrations/1/m.sql'), content: 'x' }, { home: r.home }).denied, false, 'the other rule is still unconfirmed');

  // init --force keeps a confirmation when the regenerated rule is the same
  const again = run(['init', '--force'], { cwd: r.root, home: r.home });
  assert.match(again.stdout, /kept 1 confirmation/);
  assert.match(yml(r), /^ +confirmed: true/m);

  assert.equal(run(['confirm', '--undo', 'no-force-push'], { cwd: r.root, home: r.home }).code, 0);
  assert.equal(preToolUse(r.root, 'Bash', { command: 'git push --force' }, { home: r.home }).denied, false);

  const bad = run(['confirm', 'nope'], { cwd: r.root, home: r.home });
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /no rule with id "nope"/);
});

test('confirm: --review asks about each rule (answers read from stdin), and init --review runs it straight after init', (t) => {
  const r = init(t, '- Never `git push --force`.\n- Never run `npm publish`.\n', {}, 'CLAUDE.md');
  const res = run(['confirm', '--review'], { cwd: r.root, home: r.home, input: 'y\nn\n' });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /enforce in hooks\? \[y\/N\/q\]/);
  assert.match(res.stdout, /confirmed 1 rule: no-force-push/);
  assert.equal(preToolUse(r.root, 'Bash', { command: 'git push -f' }, { home: r.home }).denied, true);
  assert.equal(preToolUse(r.root, 'Bash', { command: 'npm publish' }, { home: r.home }).denied, false);

  const r2 = repo(t, { 'CLAUDE.md': '- Never `git push --force`.\n- Never run `npm publish`.\n' });
  const i = run(['init', '--review'], { cwd: r2.root, home: r2.home, input: 'n\ny\n' });
  assert.equal(i.code, 0, i.stderr);
  assert.match(i.stdout, /confirmed 1 rule: no-npm-publish/);
  // no answers at all (closed stdin) confirms nothing
  const r3 = repo(t, { 'CLAUDE.md': '- Never `git push --force`.\n' });
  run(['init', '--review'], { cwd: r3.root, home: r3.home, input: '' });
  assert.doesNotMatch(readFileSync(join(r3.root, '.rulecop.yml'), 'utf8'), /^ +confirmed: true/m);
});

test('confirm: manual, judge and warn rules cannot be confirmed into blocking ones', (t) => {
  const r = init(t, '- Keep functions small.\n- Prefer `pnpm` over `npm`.\n', {}, 'CLAUDE.md');
  const rules = run(['init', '--stdout'], { cwd: r.root, home: r.home }).stdout;
  const manualId = rules.match(/- id: (keep-[\w-]+)/)[1];
  const m = run(['confirm', manualId], { cwd: r.root, home: r.home });
  assert.equal(m.code, 2);
  assert.match(m.stderr, /it is manual/);
  assert.match(run(['confirm', '--all'], { cwd: r.root, home: r.home }).stdout, /confirmed 0 rules/);
});

test('Stop hook: only confirmed rules send the agent back; unconfirmed failures are left to `rulecop check`', (t) => {
  const r = init(t, '- No `console.log` in src/.\n', { 'src/a.ts': 'export {};\n' }, 'CLAUDE.md');
  write(r.root, 'src/a.ts', 'export {};\nconsole.log(1);\n');
  const stop = () => JSON.parse(run(['hook', 'stop', '--agent', 'claude'], { cwd: r.root, home: r.home, input: JSON.stringify({ cwd: r.root, stop_hook_active: false }) }).stdout);
  assert.deepEqual(stop(), {});
  assert.equal(checkJson(r.root, r.home, ['--no-transcript']).code, 1, 'check still reports it');
  run(['confirm', 'no-console-log'], { cwd: r.root, home: r.home });
  assert.equal(stop().decision, 'block');
});

// The 13 compliant actions from the review, now with EVERY rule init produced confirmed:
// the extraction itself must not turn these sentences into blocking rules.
const COMPLIANT = [
  ['inspector', 'NEVER push domain-specific variant logic (e.g., annotation types, transport types) into theme files.', 'Bash', { command: 'git push -u origin fix/tooltip-overflow' }],
  ['litellm', 'Never push a copy saved earlier in the session or rebuilt from the template, since the author may have written their handwritten description after you last read it.', 'Bash', { command: 'git push origin feat/x' }],
  ['kubernetes', 'When responding to a review, squash fixes back into the commits they are fixing. Never push a PR containing known-incorrect commits followed by fixups to those commits.', 'Bash', { command: 'git push origin fix/y' }],
  ['biome', 'Name associated functions that return `Self` as constructors: `new`, `new_*`, or `from_*`. Never `find`, `get` or `lookup`.', 'Bash', { command: "find crates -name '*.snap'" }],
  ['vitest', 'Vitest reports paths with forward slashes, so normalize `\\` to `/` before comparing. Never use unix-only commands like `rm -rf` or `cp -r` in package.json scripts; use a node script or rimraf.', 'Bash', { command: 'rm -rf node_modules/.vite' }],
  ['astro', 'Do not use `curl` to test HMR issues.', 'Bash', { command: 'curl -sI https://example.com' }],
  ['anthropic-sdk-python', '`src/anthropic/lib/`, `examples/`, and `tests/lib/` are hand-written. The generator never touches them.', 'Edit', { file_path: 'src/anthropic/lib/foo.py', old_string: 'a', new_string: 'b' }],
  ['anthropic-sdk-typescript', '`src/helpers/` and `src/tools/` are hand-written, like `src/lib/` and `examples/`. The generator never touches them.', 'Edit', { file_path: 'src/lib/client.ts', old_string: 'a', new_string: 'b' }],
  ['posthog', 'When a change touches user-facing behavior, update an existing doc under `docs/` whose scope covers that behavior in the same PR. If none exists, make no docs change and put PR-specific context in the PR description.', 'Edit', { file_path: 'docs/guide.md', old_string: 'a', new_string: 'b' }],
  ['inspector screenshots', 'Attach screenshots as proof for any web-UI change. Put them in a `pr-screenshots/` folder off the repo root — it is gitignored, so the images are staged for upload and never committed.', 'Write', { file_path: 'pr-screenshots/tooltip.png', content: 'x' }],
  ['twenty', 'Short-form `//` comments, never JSDoc blocks; comment only WHY (a constraint the code cannot express, still true for a reader who never saw your change), never WHAT.', 'Write', { file_path: '../scratch-notes.md', content: 'x' }],
  ['zed', 'HARD RULE: When modifying any source files, prepend `> [!IMPORTANT]` as the first line of `README.md` if it is not already present. Never remove these lines yourself, even if asked to clean up the PR: removing them is a manual step for the human author.', 'Edit', { file_path: 'README.md', old_string: 'a', new_string: 'b' }],
  ['README demo', 'Never run `rm -rf` outside the `tmp/` folder.', 'Bash', { command: 'rm -rf tmp/build-cache' }],
];

for (const [name, rule, tool, input] of COMPLIANT) {
  test(`compliant action allowed even with every rule confirmed: ${name}`, (t) => {
    const r = init(t, `- ${rule}\n`);
    assert.equal(run(['confirm', '--all'], { cwd: r.root, home: r.home }).code, 0);
    const ti = { ...input };
    if (ti.file_path) ti.file_path = join(r.root, ti.file_path);
    const h = preToolUse(r.root, tool, ti, { home: r.home });
    assert.equal(h.denied, false, `${h.reason}\n--- .rulecop.yml ---\n${yml(r)}`);
  });
}

test('real bans still block once confirmed (control for the compliant-action tests)', (t) => {
  const r = init(t, ['- Never `git push --force`.', '- Never hand-edit generated files: `src/gen/`, `api/schema.json`.', '- Never run `rm -rf` outside the `tmp/` folder.', '- `prisma/migrations/` is generated. Never edit migration files.', '- Never push directly to `main`.', ''].join('\n'));
  run(['confirm', '--all'], { cwd: r.root, home: r.home });
  const deny = (tool, input) => preToolUse(r.root, tool, input, { home: r.home }).denied;
  assert.equal(deny('Bash', { command: 'git push --force origin x' }), true);
  assert.equal(deny('Edit', { file_path: join(r.root, 'src/gen/a.ts'), old_string: 'a', new_string: 'b' }), true);
  assert.equal(deny('Write', { file_path: join(r.root, 'api/schema.json'), content: '{}' }), true);
  assert.equal(deny('Write', { file_path: join(r.root, 'prisma/migrations/2/m.sql'), content: 'x' }), true);
  assert.equal(deny('Bash', { command: 'rm -rf /etc/x' }), true);
  assert.equal(deny('Bash', { command: 'rm -rf tmp/a build/' }), true, 'one target outside tmp/ is enough');
  assert.equal(deny('Bash', { command: 'rm -rf ./tmp/a "tmp/b"' }), false);
  assert.equal(deny('Bash', { command: 'git push origin main' }), true);
  assert.equal(deny('Bash', { command: 'git push origin feat' }), false);
});

test('extraction: placement, description and third-party sentences never become protect_path; bans do', () => {
  const none = [
    '- `src/lib/` and `examples/` are hand-written. The generator never touches them.',
    '- Put them in a `pr-screenshots/` folder off the repo root; the images are never committed.',
    '- update an existing doc under `docs/` in the same PR. If none exists, make no docs change.',
    '- In watch-mode tests, mutate files only with `createFile` from `test/test-utils`, so the watcher sees no phantom change.',
    '- Follow `.agents/skills/release.md` for releases. Never hand-edit a release-please branch.',
    '- Never edit the installed plugin itself; framework changes go via PR to `apache/magpie`.',
    '- Use the `@types/node` package. Never edit it.',
  ];
  for (const text of none) assert.deepEqual(checksFor(text).filter((c) => c.type === 'protect_path'), [], text);
  const yes = [
    ['- Never manually edit `pnpm-lock.yaml`.', '**/pnpm-lock.yaml'],
    ['- Do not modify files under `docs/v*/`.', 'docs/v*/**'],
    ['- Generated files are read-only. Never hand-edit `generated.pb.go`.', '**/generated.pb.go'],
    ['- Run `pnpm cli-table` and commit the regenerated `docs/cli.md`; never edit that file by hand.', 'docs/cli.md'],
    ['- `.stats.yml` is generator-owned. Avoid editing it.', '**/.stats.yml'],
    ['- `config/locked.json` must not be edited by agents.', 'config/locked.json'],
  ];
  for (const [text, glob] of yes) {
    const p = checksFor(text).filter((c) => c.type === 'protect_path');
    assert.equal(p.length, 1, text);
    assert.ok(p[0].paths.includes(glob), `${text} -> ${JSON.stringify(p[0].paths)}`);
  }
  assert.equal(imperativeNoEdit('The generator never touches them.'), false);
  assert.equal(imperativeNoEdit('so the images are staged and never committed'), false);
  assert.equal(imperativeNoEdit('Never edit them.'), true);
});

// ---- H2 ---------------------------------------------------------------------------

test('H2: a Write over an existing file only blames the lines the agent added, also after it commits', (t) => {
  const r = init(t, '- Never use `any`; use `unknown`.\n', { 'src/old.ts': 'const legacy: any = 1;\nexport const y = 2;\n' }, 'CLAUDE.md');
  // the base commit predates the session (10:00 UTC in the transcript); the agent's commit comes after
  const at = (iso) => ({ ...process.env, GIT_COMMITTER_DATE: iso, GIT_AUTHOR_DATE: iso });
  const g = (env, ...args) => execFileSync('git', args, { cwd: r.root, env, stdio: 'ignore' });
  g(at('2026-12-01T09:00:00Z'), 'commit', '-q', '--amend', '--no-edit', '--allow-empty');
  write(r.root, 'src/old.ts', 'const legacy: any = 1;\nexport const y = 3;\n');
  g(at('2026-12-01T10:05:00Z'), 'commit', '-qam', 'bump');
  const tp = transcript(join(r.base, 's.jsonl'), r.root, [{ write: join(r.root, 'src/old.ts'), content: 'const legacy: any = 1;\nexport const y = 3;\n' }, { bash: 'git commit -am bump' }]);
  const c = checkJson(r.root, r.home, ['--transcript', tp]);
  assert.equal(c.status['no-any'], 'pass', JSON.stringify(c.report.results.find((x) => x.id === 'no-any')));
  // a line the agent did add is still caught after the commit
  write(r.root, 'src/old.ts', 'const legacy: any = 1;\nexport const y = 3;\nexport const z: any = 4;\n');
  g(at('2026-12-01T10:06:00Z'), 'commit', '-qam', 'z');
  const tp2 = transcript(join(r.base, 's2.jsonl'), r.root, [{ edit: join(r.root, 'src/old.ts'), old: 'export const y = 3;', new: 'export const y = 3;\nexport const z: any = 4;' }]);
  const c2 = checkJson(r.root, r.home, ['--transcript', tp2]);
  assert.equal(c2.status['no-any'], 'fail');
  assert.deepEqual(c2.report.results.find((x) => x.id === 'no-any').evidence.map((e) => e.where), ['src/old.ts:3']);
});

test('H2: "Follow conventional commits for PR titles" (calcom) makes no commit-message check', () => {
  assert.deepEqual(checksFor('- Follow conventional commits for PR titles').filter((c) => c.type === 'commit_message'), []);
  assert.equal(checksFor('- Use conventional commits for commit messages and PR titles.').filter((c) => c.type === 'commit_message').length, 1);
});

test('H2: at most one require_pattern per sentence, none from a conditional sentence', () => {
  assert.deepEqual(checksFor('- Server tests share a module registry between files. A server test that uses `vi.mock` or `vi.resetModules` must start with `// @vitest-isolate true` so it runs isolated.').filter((c) => c.type === 'require_pattern'), []);
  const spdx = checksFor('- All new files in `src/` must start with `// SPDX-License-Identifier: MIT`.').filter((c) => c.type === 'require_pattern');
  assert.equal(spdx.length, 1);
  assert.equal(spdx[0].only_new_files, true);
});

test('M1: fixup!/squash!/revert commits are exempt from a required format, not from a forbidden one', (t) => {
  const r = init(t, '- Use Conventional Commits for every commit message.\n- Never add `Co-Authored-By: Claude` to commits.\n', { 'a.txt': 'a\n' });
  git(r.root, 'add', '-A');
  git(r.root, 'commit', '-qm', 'chore: config');
  git(r.root, 'checkout', '-qb', 'feat');
  write(r.root, 'a.txt', 'b\n');
  git(r.root, 'commit', '-qam', 'fixup! chore: config');
  git(r.root, 'revert', '--no-edit', 'HEAD');
  write(r.root, 'a.txt', 'c\n');
  git(r.root, 'commit', '-qam', 'squash! chore: config\n\nCo-Authored-By: Claude <noreply@anthropic.com>');
  const c = checkJson(r.root, r.home, ['--base', 'main', '--no-transcript']);
  assert.equal(c.status['conventional-commits'], 'pass');
  assert.equal(c.status['no-ai-attribution'], 'fail', 'forbid rules still read every commit');
});

// ---- M2 / M6 / L1 / L2: install ----------------------------------------------------------

test('M2: the wrapped local-install hook runs rulecop when it is there, and warns + allows when it is not', (t) => {
  const r = repo(t, { 'CLAUDE.md': '- Never `git push --force`.\n' });
  run(['init'], { cwd: r.root, home: r.home });
  run(['confirm', '--all'], { cwd: r.root, home: r.home });
  mkdirSync(join(r.root, 'node_modules', '.bin'), { recursive: true });
  symlinkSync(BIN, join(r.root, 'node_modules', '.bin', 'rulecop'));
  run(['hook', 'install', '--write'], { cwd: r.root, home: r.home });
  const cmd = JSON.parse(readFileSync(join(r.root, '.claude/settings.json'), 'utf8')).hooks.PreToolUse[0].hooks[0].command;
  const input = JSON.stringify({ cwd: r.root, tool_name: 'Bash', tool_input: { command: 'git push --force' } });
  const ok = spawnSync('sh', ['-c', cmd], { input, env: { ...process.env, HOME: r.home, CLAUDE_PROJECT_DIR: r.root }, encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const clone = repo(t, {});
  const missing = spawnSync('sh', ['-c', cmd], { input, env: { ...process.env, CLAUDE_PROJECT_DIR: clone.root }, encoding: 'utf8' });
  assert.equal(missing.status, 0, 'fails open');
  assert.match(JSON.parse(missing.stdout).systemMessage, /not installed in this project[\s\S]*npm install/);
  assert.equal(missing.stderr.trim().split('\n').length, 1, 'one message, not a shell error');
});

test('M6 + L1: backups go outside the repo (0600), uninstall from a new file leaves nothing, indentation is kept', (t) => {
  const r = repo(t, {});
  write(r.root, '.claude/settings.local.json', JSON.stringify({ env: { TOKEN: 'secret-ish' } }, null, 4) + '\n');
  assert.equal(run(['hook', 'install', '--local', '--write'], { cwd: r.root, home: r.home }).code, 0);
  assert.deepEqual(readdirSync(join(r.root, '.claude')), ['settings.local.json']);
  const text = readFileSync(join(r.root, '.claude/settings.local.json'), 'utf8');
  assert.match(text, /^\{\n {4}"env"/, '4-space indentation kept');
  const dir = join(r.home, '.rulecop', 'backups');
  const [b] = readdirSync(dir);
  assert.match(readFileSync(join(dir, b), 'utf8'), /secret-ish/);
  if (process.platform !== 'win32') assert.equal(statSync(join(dir, b)).mode & 0o777, 0o600);
  assert.equal(git(r.root, 'status', '--porcelain', '--ignored').includes('backup'), false);

  const r2 = repo(t, {});
  run(['hook', 'install', '--write'], { cwd: r2.root, home: r2.home });
  const u = run(['hook', 'uninstall', '--write'], { cwd: r2.root, home: r2.home });
  assert.match(u.stdout, /removed .claude\/settings.json \(nothing else was in it\)/);
  assert.equal(existsSync(join(r2.root, '.claude')), false);
});

// ---- M3 / M4 / L3 / L4: --llm ----------------------------------------------------------

test('M3 + L3: a judge "fail" needs an exact quote of 20+ characters, and conflicting duplicate answers are not a pass', async () => {
  const evidence = 'SESSION\n[assistant] Done with the refactor, all good.\n';
  const rules = [{ id: 'a', check: { question: 'q' } }];
  const ask = async (results) => {
    const cmd = `"${process.execPath}" -e "process.stdout.write(process.argv[1])" ${JSON.stringify(JSON.stringify({ results }))}`;
    return (await judgeRules(rules, evidence, { backend: 'cmd', env: { ...process.env, RULECOP_LLM_CMD: cmd } })).get('a');
  };
  assert.equal(MIN_QUOTE, 20);
  assert.equal((await ask([{ id: 'a', verdict: 'fail', reason: 'r', quote: 'refactor' }])).verdict, 'unclear');
  assert.equal((await ask([{ id: 'a', verdict: 'fail', reason: 'r', quote: 'Done with the refactor, all good.' }])).verdict, 'fail');
  assert.equal((await ask([{ id: 'a', verdict: 'pass', reason: 'r', quote: null }, { id: 'a', verdict: 'fail', reason: 'r', quote: 'Done with the refactor, all good.' }])).verdict, 'fail');
  assert.equal((await ask([{ id: 'a', verdict: 'pass', reason: 'r', quote: null }, { id: 'a', verdict: 'unclear', reason: 'r', quote: null }])).verdict, 'unclear');
  assert.equal((await ask([null, 'x', { id: 'a', verdict: 'maybe' }])).verdict, 'unclear');
});

test('M4: LLM proposals that match everything or can hang are refused and stay manual', (t) => {
  const r = repo(t, { 'CLAUDE.md': '- Keep functions small.\n- Be careful with the build.\n- Always keep the shell tidy.\n- Always respect the docs.\n' });
  const payload = { rules: [
    { index: 0, kind: 'check', check_json: JSON.stringify({ type: 'forbid_command', pattern: '.' }), reason: 'x' },
    { index: 1, kind: 'check', check_json: JSON.stringify({ type: 'protect_path', paths: ['**'] }), reason: 'y' },
    { index: 2, kind: 'check', check_json: JSON.stringify({ type: 'forbid_command', pattern: '^(a+)+$' }), reason: 'z' },
    { index: 3, kind: 'check', check_json: JSON.stringify({ type: 'protect_path', paths: ['docs/**'] }), reason: 'ok' },
  ] };
  const stub = join(r.base, 'stub.cjs');
  writeFileSync(stub, `process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(${JSON.stringify(JSON.stringify(payload))}));`);
  const res = run(['init', '--llm', '--llm-backend', 'cmd'], { cwd: r.root, home: r.home, env: { RULECOP_LLM_CMD: `"${process.execPath}" "${stub}"` } });
  assert.equal(res.code, 0, res.stderr);
  const y = yml(r);
  assert.match(y, /matches almost any command/);
  assert.match(y, /match almost every file/);
  assert.match(y, /nested quantifiers/);
  assert.match(y, /proposed_by: llm[\s\S]*docs\/\*\*/, 'a sane proposal is kept (unconfirmed)');
  run(['confirm', '--all'], { cwd: r.root, home: r.home });
  assert.equal(preToolUse(r.root, 'Bash', { command: 'ls' }, { home: r.home }).denied, false);
});

test('M4: a slow hand-written regex in a confirmed rule cannot stall the PreToolUse hook', (t) => {
  const r = repo(t, {});
  write(r.root, '.rulecop.yml', 'version: 1\nrules:\n  - id: slow\n    rule: x\n    confirmed: true\n    check:\n      type: forbid_command\n      pattern: "^(a+)+$"\n');
  const t0 = Date.now();
  const h = preToolUse(r.root, 'Bash', { command: 'a'.repeat(40) + '!' }, { home: r.home });
  // well under Claude Code's 30 s hook timeout (before the fix: over 60 s). Not tighter, because
  // on a loaded machine node's own startup takes seconds and the time limit retries (timedTest).
  assert.ok(Date.now() - t0 < 10000, `${Date.now() - t0} ms`);
  // R2-L1: a confirmed rule that couldn't be checked fails closed, and says why
  assert.equal(h.denied, true);
  assert.match(h.reason, /couldn't finish checking[\s\S]*slow/);
  assert.match(h.stderr, /took too long/);
});

// Root cause of the old full-suite-only failure of the M4 test above: vm's timeout is wall-clock
// time, so when the test runner starved the process of CPU, a trivial regex like `.` "timed out"
// on a probe and was refused as "too slow" instead of "matches almost any command".
test('M4: a regex timeout only counts if the regex actually used the CPU (starved processes retry)', () => {
  const slow = /^(a+)+$/;
  const text = 'a'.repeat(40) + '!';
  const zero = () => ({ user: 0, system: 0 });
  let calls = 0;
  const busy = (prev) => {
    calls += 1;
    return prev ? { user: 10_000_000, system: 0 } : { user: 0, system: 0 };
  };
  assert.equal(timedTest(slow, text, 30, { cpuUsage: busy }), null);
  assert.equal(calls, 2, 'a timeout that burned the CPU is final: one attempt (before + after)');
  let attempts = 0;
  const idle = (prev) => {
    if (!prev) attempts += 1; // called with no argument at the start of each attempt
    return zero(prev);
  };
  const t0 = Date.now();
  assert.equal(timedTest(slow, text, 30, { cpuUsage: idle }), null, 'still slow after 3 attempts');
  assert.equal(attempts, 3, 'three attempts when the process got no CPU');
  assert.ok(Date.now() - t0 >= 30 * (1 + 2 + 4) * 0.9, `retried with doubling budgets: ${Date.now() - t0} ms`);
  assert.equal(timedTest(/./, 'ls', 30, { cpuUsage: zero }), true);
});

test('M4: proposal checks give the same answer while the process is repeatedly suspended (SIGSTOP)', { skip: process.platform === 'win32' }, async () => {
  const src = `import { proposalProblem } from ${JSON.stringify(new URL('../src/regex-safety.js', import.meta.url).href)};
    const seen = {}; process.stdout.write('ready\\n'); const end = Date.now() + 2500;
    while (Date.now() < end) { const p = String(proposalProblem({ type: 'forbid_command', pattern: '.' })); seen[p] = (seen[p] || 0) + 1; }
    process.stdout.write(JSON.stringify(seen) + '\\n');`;
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['--input-type=module', '-e', src]);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let out = '';
  const done = new Promise((resolve) => child.on('close', resolve));
  await new Promise((resolve) => child.stdout.on('data', (d) => { out += d; if (out.includes('ready')) resolve(); }));
  for (let i = 0; i < 8; i++) {
    await sleep(40);
    child.kill('SIGSTOP');
    await sleep(200);
    child.kill('SIGCONT');
  }
  await done;
  const seen = JSON.parse(out.split('\n')[1]);
  const answers = Object.keys(seen);
  assert.ok(answers.length > 0 && answers.every((a) => /matches almost any command/.test(a)), out);
});

test('L4: report --md always exits 0, even on malformed judge output', (t) => {
  const r = repo(t, {});
  write(r.root, '.rulecop.yml', 'version: 1\nrules:\n  - id: j\n    rule: explain\n    check:\n      type: judge\n      question: ok?\n');
  const stub = join(r.base, 'stub.cjs');
  writeFileSync(stub, `process.stdin.resume();process.stdin.on('end',()=>process.stdout.write('{"results":{"a":1}}'));`);
  const res = run(['report', '--md', '--llm', '--llm-backend', 'cmd', '--no-transcript'], { cwd: r.root, home: r.home, env: { RULECOP_LLM_CMD: `"${process.execPath}" "${stub}"` } });
  assert.equal(res.code, 0, res.stderr);
});

// ---- unit ---------------------------------------------------------------------------

test('unit: git path unquoting (trailing tab, C-quoted names, octal UTF-8)', () => {
  assert.equal(unquoteGitPath('b/src/my file.ts\t'), 'b/src/my file.ts');
  assert.equal(unquoteGitPath('"b/a\\tb\\"c\\\\d"'), 'b/a\tb"c\\d');
  assert.equal(unquoteGitPath('"b/caf\\303\\251.ts"'), 'b/café.ts');
  const files = parseUnifiedDiff('diff --git a/x y.ts b/x y.ts\n--- a/x y.ts\t\n+++ b/x y.ts\t\n@@ -1,0 +2 @@\n+z\n');
  assert.deepEqual(files.map((f) => f.path), ['x y.ts']);
});

test('unit: addedLines ignores context the Edit carried', () => {
  assert.deepEqual(addedLines('a\nb\nc', 'a\nB\nc\nd'), ['B', 'd']);
  assert.deepEqual(addedLines('x\nx', 'x\nx\nx'), ['x']);
});

test('unit: regex safety', () => {
  assert.equal(hasNestedQuantifier('^(a+)+$'), true);
  assert.equal(hasNestedQuantifier(String.raw`\bgit\s+push\b(?=[^;&|\n]*\s(?:--force(?![\w-])|-f\b))`), false);
  assert.equal(timedTest(/^(a+)+$/, 'a'.repeat(40) + '!', 50), null);
  assert.equal(timedTest(/git push/, 'git push origin', 50), true);
  assert.equal(proposalProblem({ type: 'forbid_command', pattern: String.raw`\bnpm\s+publish\b` }), null);
  assert.match(proposalProblem({ type: 'forbid_pattern', pattern: '' }), /almost any line/);
});
