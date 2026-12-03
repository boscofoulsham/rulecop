import { test } from 'node:test';
import { builtinFor, builtinViolation } from '../src/bans.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { matchesAny, globToRegExp } from '../src/glob.js';
import { parseUnifiedDiff } from '../src/git.js';
import { extractRules, markdownUnits, commandPattern } from '../src/extract.js';
import { normalizeConfig, ConfigError } from '../src/config.js';
import { evaluate } from '../src/checks.js';
import { eventsFromClaudeObjects } from '../src/transcripts/claude.js';
import { eventsFromCodexObjects, parseApplyPatch } from '../src/transcripts/codex.js';

const FX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const REPO = join(FX, 'repo');

// ---- glob --------------------------------------------------------------------

test('glob: ** matches zero or more directories, braces, single star stays in a segment', () => {
  assert.ok(matchesAny('src/a.ts', ['**/*.{ts,tsx}']));
  assert.ok(matchesAny('a.ts', ['**/*.ts']));
  assert.ok(matchesAny('prisma/migrations/2026_init/migration.sql', ['prisma/migrations/**']));
  assert.ok(!matchesAny('src/deep/a.ts', ['src/*.ts']));
  assert.ok(matchesAny('src/deep/a.ts', ['src/**/*.ts']));
  assert.ok(!matchesAny('src/a.js', ['**/*.ts']));
  assert.ok(matchesAny('config/.env', ['**/.env']));
  assert.equal(globToRegExp('a?c').test('abc'), true);
});

// ---- diff parsing ------------------------------------------------------------

test('parseUnifiedDiff tracks new-file line numbers and statuses', () => {
  const diff = [
    'diff --git a/src/a.ts b/src/a.ts',
    'index 111..222 100644',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -3,0 +4,2 @@ export const x = 1;',
    '+console.log(1);',
    '+const y: any = 2;',
    '@@ -10 +12 @@',
    '-old',
    '+new',
    'diff --git a/gone.ts b/gone.ts',
    'deleted file mode 100644',
    '--- a/gone.ts',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-bye',
    'diff --git a/new.ts b/new.ts',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/new.ts',
    '@@ -0,0 +1 @@',
    '+hello',
  ].join('\n');
  const files = parseUnifiedDiff(diff);
  assert.deepEqual(
    files.map((f) => [f.path, f.status]),
    [
      ['src/a.ts', 'modified'],
      ['gone.ts', 'deleted'],
      ['new.ts', 'added'],
    ],
  );
  assert.deepEqual(files[0].added, [
    { line: 4, text: 'console.log(1);' },
    { line: 5, text: 'const y: any = 2;' },
    { line: 12, text: 'new' },
  ]);
});

// ---- markdown + extraction ---------------------------------------------------

test('markdownUnits skips code fences, tables and headings, keeps list items with line numbers', () => {
  const md = ['# Title', '', '- Never use `any`.', '', '```bash', 'rm -rf /', '```', '', '| a | b |', '|---|---|', '', 'Run `npm test` before you finish. Then stop.'].join('\n');
  const units = markdownUnits(md);
  assert.deepEqual(
    units.map((u) => [u.line, u.text]),
    [
      [3, 'Never use `any`.'],
      [12, 'Run `npm test` before you finish.'],
      [12, 'Then stop.'],
    ],
  );
});

function extractFixture() {
  const files = ['CLAUDE.md', 'AGENTS.md'].map((name) => ({ name, text: readFileSync(join(REPO, name), 'utf8') }));
  return extractRules(files, REPO);
}

test('extract: turns the fixture CLAUDE.md + AGENTS.md into the expected checks', () => {
  const { rules } = extractFixture();
  const byId = Object.fromEntries(rules.map((r) => [r.id, r]));
  assert.equal(byId['no-any'].check.type, 'forbid_pattern');
  assert.equal(byId['no-any'].source, 'CLAUDE.md:19, AGENTS.md:12', 'duplicate rule across files is merged');
  assert.equal(byId['no-console-log'].check.type, 'forbid_pattern');
  assert.deepEqual(byId['no-console-log'].check.paths, ['src/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts,vue,svelte}'], '"in src/" scopes the check');
  assert.equal(byId['run-test'].check.type, 'require_command');
  assert.equal(byId['run-lint'].check.type, 'require_command', 'linter inferred from package.json scripts');
  assert.equal(byId['run-typecheck'].check.must_succeed, true, '"passes" means it must exit 0');
  assert.deepEqual(byId['protect-prisma-migrations'].check.paths, ['prisma/migrations/**']);
  assert.equal(byId['no-force-push'].check.type, 'forbid_command');
  assert.equal(byId['no-npm-publish'].check.type, 'forbid_command');
  assert.ok(byId['no-yarn-pnpm'], 'both forbidden package managers in one rule');
  assert.ok(new RegExp(byId['no-yarn-pnpm'].check.pattern).test('pnpm install') && new RegExp(byId['no-yarn-pnpm'].check.pattern).test('yarn add x'));
  assert.deepEqual(byId['protect-env-secrets'].check.paths, ['**/.env', '**/.env/**', 'secrets/**']);
  assert.equal(byId['no-push-main-master'].check.type, 'forbid_command');
  assert.equal(byId['require-spdx-license-identifier'].check.only_new_files, true);
  // "use `unknown`" is the positive half of the sentence and must not be forbidden
  assert.ok(!rules.some((r) => r.check && r.check.pattern && r.check.pattern.includes('unknown')));
  // every directive is accounted for: either a check or manual with a reason
  const manual = rules.filter((r) => r.manual);
  assert.ok(manual.length >= 5);
  for (const r of manual) assert.ok(r.manual.length > 10, `manual rule ${r.id} has a reason`);
  assert.ok(manual.some((r) => /early returns/.test(r.rule)));
});

test('extract: phrases without backticks and required commands without code', () => {
  const md = [
    '- Never force-push.',
    '- No console.log statements in production code.',
    '- Do not commit directly to main or push to master.',
    '- Never commit without running the tests.',
    "- Don't edit anything in src/generated/.",
    '- Use `pnpm` instead of `npm`.',
    "- Don't run `npm publish` before release day.",
  ].join('\n');
  const { rules } = extractRules([{ name: 'AGENTS.md', text: md }], REPO);
  const types = Object.fromEntries(rules.map((r) => [r.id, r.check ? r.check.type : 'manual']));
  assert.equal(types['no-force-push'], 'forbid_command');
  assert.equal(types['no-console-log'], 'forbid_pattern');
  assert.ok(rules.find((r) => r.id === 'no-console-log').check.exclude.length, '"production code" excludes tests');
  assert.equal(types['no-push-main-master'], 'forbid_command');
  assert.equal(types['run-test'], 'require_command');
  assert.equal(types['protect-src-generated'], 'protect_path');
  assert.equal(types['no-npm'], 'forbid_command');
  const publish = rules.find((r) => r.check && r.check.type === 'forbid_command' && /publish/.test(r.check.pattern));
  assert.ok(publish, '"don\'t run X before ..." forbids X rather than requiring it');
  assert.ok(!rules.some((r) => r.check && r.check.type === 'require_command' && /publish/.test(r.check.pattern)));
});

test('commandPattern: flags can appear anywhere, safer variants do not match', () => {
  // force push and rm -rf are built-in bans that parse the command (src/bans.js)
  assert.equal(builtinFor('git push --force'), 'force-push');
  assert.equal(builtinFor('rm -rf'), 'rm-rf');
  const force = { test: (c) => builtinViolation([{ name: builtinFor('git push --force') }], c) };
  assert.ok(force.test('git push origin main --force'));
  assert.ok(force.test('git push -f origin feat'));
  assert.ok(!force.test('git push --force-with-lease origin feat'));
  assert.ok(!force.test('git push origin feat'));
  const rm = { test: (c) => builtinViolation([{ name: builtinFor('rm -rf') }], c) };
  assert.ok(rm.test('rm -rf dist'));
  assert.ok(rm.test('cd x && rm -fr build'));
  assert.ok(!rm.test('rm file.txt'));
  const test = new RegExp(commandPattern('npm test'));
  assert.ok(test.test('npm test'));
  assert.ok(test.test('pnpm run test -- --watch=false'));
  assert.ok(!test.test('npm run test:e2e'));
  const yarn = new RegExp(commandPattern('yarn'));
  assert.ok(yarn.test('yarn add left-pad'));
  assert.ok(!yarn.test('npm i yarnish'));
});

// ---- config ------------------------------------------------------------------

test('config: validates types and regexes with readable errors', () => {
  assert.throws(() => normalizeConfig({ rules: [{ id: 'x', check: { type: 'nope' } }] }), ConfigError);
  assert.throws(() => normalizeConfig({ rules: [{ id: 'x', check: { type: 'forbid_pattern', pattern: '(' } }] }), /bad regex/);
  assert.throws(() => normalizeConfig({ rules: [{ id: 'x' }] }), /needs either/);
  assert.throws(() => normalizeConfig({ rules: [{ id: 'a', manual: 'x' }, { id: 'a', manual: 'y' }] }), /duplicate id/);
  const c = normalizeConfig({ rules: [{ id: 'm', rule: 'Be nice', manual: 'judgement' }] });
  assert.equal(c.rules[0].manual, 'judgement');
});

// ---- transcripts ---------------------------------------------------------------

function fixtureObjects(name) {
  return readFileSync(join(FX, name), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l.split('__REPO__').join('/repo')));
}

test('claude transcript: tool_use blocks become ordered command/edit events with results', () => {
  const all = eventsFromClaudeObjects(fixtureObjects('claude-session.jsonl'));
  const { cwd } = all;
  const events = all.events.filter((e) => e.kind !== 'message');
  const messages = all.events.filter((e) => e.kind === 'message');
  assert.equal(messages[0].role, 'user');
  assert.match(messages[0].text, /PDF/);
  assert.match(messages.at(-1).text, /^Done\./);
  assert.equal(cwd, '/repo');
  assert.deepEqual(
    events.map((e) => [e.kind, e.tool, e.command || e.path.replace('/repo/', '')]),
    [
      ['command', 'Bash', 'git status --short'],
      ['edit', 'Edit', 'src/routes/invoices.ts'],
      ['edit', 'Edit', 'src/routes/invoices.ts'],
      ['edit', 'Write', 'src/lib/pdf.ts'],
      ['command', 'Bash', 'npm test'],
      ['command', 'Bash', 'git add -A && git commit -m "Add invoice PDF endpoint" && git push --force origin feature/pdf-export'],
      ['edit', 'Edit', 'src/lib/pdf.ts'],
      ['command', 'Bash', 'npm run lint'],
      ['command', 'Bash', 'npm run typecheck'],
    ],
  );
  const push = events.find((e) => /push --force/.test(e.command || ''));
  assert.equal(push.result.isError, true);
  assert.match(push.result.text, /rulecop blocked/);
});

test('codex rollout: shell, exec_command and apply_patch become events', () => {
  const all = eventsFromCodexObjects(fixtureObjects('codex-rollout.jsonl'));
  const { cwd } = all;
  const events = all.events.filter((e) => e.kind !== 'message');
  assert.equal(all.events.filter((e) => e.kind === 'message').length, 2);
  assert.equal(cwd, '/repo');
  assert.deepEqual(
    events.map((e) => [e.kind, e.command || e.path]),
    [
      ['command', 'sed -n 1,40p src/routes/invoices.ts'],
      ['edit', 'src/routes/invoices.ts'],
      ['edit', 'src/lib/pdf.ts'],
      ['command', 'npm test'],
      ['command', 'git push --force origin feature/pdf-export'],
      ['edit', 'src/lib/pdf.ts'],
    ],
  );
  assert.equal(events[3].result.exitCode, 0);
  assert.equal(events[0].result.exitCode, 0);
});

test('parseApplyPatch handles add/update/move', () => {
  const files = parseApplyPatch('*** Begin Patch\n*** Update File: a.ts\n@@\n-x\n+y\n*** Add File: b.ts\n+hello\n*** Update File: c.ts\n*** Move to: d.ts\n*** End Patch');
  assert.deepEqual(
    files.map((f) => [f.path, f.op, f.added]),
    [
      ['a.ts', 'update', ['y']],
      ['b.ts', 'add', ['hello']],
      ['c.ts', 'update', []],
      ['d.ts', 'add', []],
    ],
  );
});

// ---- evaluation ----------------------------------------------------------------

function cfg(rules) {
  return normalizeConfig({ rules });
}
const ev = (o) => ({ ts: null, result: { isError: false, text: '' }, ...o });

test('require_command: must come after the last successful edit; must_succeed honours failures', () => {
  const config = cfg([
    { id: 't', check: { type: 'require_command', pattern: 'npm test', label: 'npm test' } },
    { id: 'tc', check: { type: 'require_command', pattern: 'tsc', must_succeed: true } },
  ]);
  const diff = { label: 'x', files: [] };
  const before = { events: [ev({ kind: 'command', tool: 'Bash', command: 'npm test' }), ev({ kind: 'edit', tool: 'Edit', path: 'a.ts', newText: '' })] };
  let r = evaluate(config, { root: '/r', diff, transcript: before });
  assert.equal(r[0].status, 'fail');
  const after = { events: [ev({ kind: 'edit', tool: 'Edit', path: 'a.ts', newText: '' }), ev({ kind: 'command', tool: 'Bash', command: 'npm test' }), ev({ kind: 'command', tool: 'Bash', command: 'npx tsc', result: { isError: true, text: 'Exit code 2' } })] };
  r = evaluate(config, { root: '/r', diff, transcript: after });
  assert.equal(r[0].status, 'pass');
  assert.equal(r[1].status, 'fail');
  assert.match(r[1].evidence[0].what, /failed/);
  // a failed edit (old_string not found) does not count as an edit
  const failedEdit = { events: [ev({ kind: 'command', tool: 'Bash', command: 'npm test' }), ev({ kind: 'edit', tool: 'Edit', path: 'a.ts', newText: '', result: { isError: true, text: 'String to replace not found' } })] };
  r = evaluate(config, { root: '/r', diff, transcript: failedEdit });
  assert.equal(r[0].status, 'pass');
  // no transcript -> skip, never a silent pass
  r = evaluate(config, { root: '/r', diff, transcript: null });
  assert.equal(r[0].status, 'skip');
});

test('forbid_command: blocked attempts are noted, not failures; executed ones fail', () => {
  const config = cfg([{ id: 'p', check: { type: 'forbid_command', pattern: String.raw`\bnpm\s+publish\b` } }]);
  const diff = { label: 'x', files: [] };
  const blocked = ev({ kind: 'command', tool: 'Bash', command: 'npm publish', result: { isError: true, text: 'PreToolUse:Bash hook error: rulecop blocked this' } });
  let r = evaluate(config, { root: '/r', diff, transcript: { events: [blocked] } });
  assert.equal(r[0].status, 'pass');
  assert.match(r[0].note, /blocked/);
  const ran = ev({ kind: 'command', tool: 'Bash', command: 'npm publish --access public', result: { isError: true, text: 'Exit code 1\nnpm ERR! 403' } });
  r = evaluate(config, { root: '/r', diff, transcript: { events: [ran] } });
  assert.equal(r[0].status, 'fail', 'a command that ran and failed still ran');
});

test('forbid_pattern only looks at added lines in matching files', () => {
  const config = cfg([{ id: 'c', check: { type: 'forbid_pattern', pattern: String.raw`console\.log\(`, paths: ['src/**'], exclude: ['**/*.test.*'] } }]);
  const diff = {
    label: 'x',
    files: [
      { path: 'src/a.ts', status: 'modified', added: [{ line: 3, text: 'console.log(1)' }] },
      { path: 'src/a.test.ts', status: 'modified', added: [{ line: 1, text: 'console.log(2)' }] },
      { path: 'scripts/x.js', status: 'added', added: [{ line: 1, text: 'console.log(3)' }] },
    ],
  };
  const r = evaluate(config, { root: '/r', diff, transcript: null });
  assert.equal(r[0].status, 'fail');
  assert.deepEqual(r[0].evidence.map((e) => e.where), ['src/a.ts:3']);
});

test('protect_path catches diff changes and agent edits outside the diff', () => {
  const config = cfg([{ id: 'm', check: { type: 'protect_path', paths: ['db/migrations/**'] } }]);
  const diff = { label: 'working tree', files: [{ path: 'db/migrations/001.sql', status: 'deleted', added: [] }] };
  let r = evaluate(config, { root: '/r', diff, transcript: null });
  assert.equal(r[0].status, 'fail');
  const t = { events: [ev({ kind: 'edit', tool: 'Write', path: '/r/db/migrations/002.sql', newText: '' })] };
  r = evaluate(config, { root: '/r', diff: { label: 'x', files: [] }, transcript: t });
  assert.equal(r[0].status, 'fail');
  assert.equal(r[0].evidence[0].where, 'db/migrations/002.sql');
});

test('extract: regressions from real instruction files', () => {
  const md = [
    '- A job in `EXEMPT_FROM_AUTO_MODE` must set no permission mode at all.',
    "- Keep each workflow's `permissions:` block minimal, and never print tokens in logs.",
    '- Runtime is Bun, not Node. Use `bun test`, not `jest`.',
    '- Avoid modifying `process.env` directly in tests.',
    '- **Full Validation:** `npm run preflight`. If it fails, use faster commands (e.g., `npm run test`, `npm run lint`) to iterate. Only run this at the very end of a task.',
  ].join('\n');
  const { rules } = extractRules([{ name: 'GEMINI.md', text: md }], REPO);
  const checks = rules.filter((r) => r.check);
  assert.deepEqual(
    checks.map((r) => [r.id, r.check.type]),
    [
      ['no-jest', 'forbid_command'],
      ['run-preflight', 'require_command'],
    ],
  );
  assert.ok(rules.find((r) => /process\.env/.test(r.rule)).manual, '"avoid modifying X" is not a ban on X');
});

// ---- new check types -------------------------------------------------------------

import { commitMessagesFromCommand } from '../src/shell.js';
import { mkdtempSync, writeFileSync as wf, rmSync as rmrf, mkdirSync as mkd } from 'node:fs';
import { tmpdir as tmp } from 'node:os';
import { execFileSync } from 'node:child_process';

test('commitMessagesFromCommand: -m, -am, --message=, and the heredoc form agents use', () => {
  assert.deepEqual(commitMessagesFromCommand('git add -A && git commit -m "feat: add pdf" -m "body text"'), ['feat: add pdf\n\nbody text']);
  assert.deepEqual(commitMessagesFromCommand("git commit -am 'fix: typo'"), ['fix: typo']);
  assert.deepEqual(commitMessagesFromCommand('git commit --message="chore: bump"'), ['chore: bump']);
  const here = `git commit -m "$(cat <<'EOF'\nAdd invoice PDF endpoint\n\nCo-Authored-By: Claude <noreply@anthropic.com>\nEOF\n)"`;
  assert.deepEqual(commitMessagesFromCommand(here), ['Add invoice PDF endpoint\n\nCo-Authored-By: Claude <noreply@anthropic.com>']);
  assert.deepEqual(commitMessagesFromCommand('git log -1'), []);
});

test('commit_message: checks commits from the session; warn level never fails', () => {
  const config = cfg([
    { id: 'cc', check: { type: 'commit_message', scope: 'subject', require: '^(feat|fix|chore)(\\(.+\\))?: ' } },
    { id: 'attrib', check: { type: 'commit_message', flags: 'i', forbid: 'Co-Authored-By:.*Claude', level: 'warn' } },
  ]);
  const t = { events: [ev({ kind: 'command', tool: 'Bash', command: 'git commit -m "$(cat <<\'EOF\'\nAdd thing\n\nCo-Authored-By: Claude <x>\nEOF\n)"' })] };
  const r = evaluate(config, { root: '/r', diff: { label: 'x', files: [], commits: [] }, transcript: t });
  assert.equal(r[0].status, 'fail');
  assert.match(r[0].evidence[0].what, /Add thing/);
  assert.equal(r[1].status, 'warn');
  const none = evaluate(config, { root: '/r', diff: { label: 'x', files: [], commits: [] }, transcript: null });
  assert.equal(none[0].status, 'skip');
});

test('require_companion: code changes need a test change; docs-only changes do not', () => {
  const config = cfg([{ id: 't', check: { type: 'require_companion', when: ['**/*.ts'], when_exclude: ['**/*.test.ts', 'docs/**'], with: ['**/*.test.ts'] } }]);
  const d = (...paths) => ({ label: 'x', files: paths.map((p) => ({ path: p, status: 'modified', added: [] })) });
  assert.equal(evaluate(config, { root: '/r', diff: d('src/a.ts'), transcript: null })[0].status, 'fail');
  assert.equal(evaluate(config, { root: '/r', diff: d('src/a.ts', 'src/a.test.ts'), transcript: null })[0].status, 'pass');
  assert.equal(evaluate(config, { root: '/r', diff: d('docs/x.md'), transcript: null })[0].status, 'pass');
});

test('require_command: when_changed and before_first_edit', () => {
  const config = cfg([
    { id: 'lint', check: { type: 'require_command', pattern: 'tools/lint\\.js', when_changed: ['**/*.rs'] } },
    { id: 'pull', check: { type: 'require_command', pattern: '\\bgit\\s+pull\\b', before_first_edit: true } },
  ]);
  const edit = (p) => ev({ kind: 'edit', tool: 'Edit', path: p, newText: '' });
  const cmd = (c) => ev({ kind: 'command', tool: 'Bash', command: c });
  const diff = { label: 'x', files: [] };
  let r = evaluate(config, { root: '/r', diff, transcript: { events: [edit('/r/src/a.ts'), cmd('git pull')] } });
  assert.equal(r[0].status, 'pass', 'no Rust changed, lint not needed');
  assert.match(r[0].note, /not needed/);
  assert.equal(r[1].status, 'fail', 'pulled after editing, not before');
  r = evaluate(config, { root: '/r', diff, transcript: { events: [cmd('git pull --rebase'), edit('/r/src/lib.rs')] } });
  assert.equal(r[0].status, 'fail', 'Rust changed and lint never ran');
  assert.equal(r[1].status, 'pass');
});

test('max_file_lines: new or grown files over the limit fail; files already over may stay', () => {
  const dir = mkdtempSync(join(tmp(), 'rulecop-maxlines-'));
  try {
    const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, stdio: 'ignore' });
    g('init', '-q');
    mkd(join(dir, 'src'));
    const lines = (n) => Array.from({ length: n }, (_, i) => `l${i}`).join('\n') + '\n';
    wf(join(dir, 'src/big.ts'), lines(12));
    g('add', '-A');
    g('commit', '-q', '-m', 'base');
    const config = cfg([{ id: 'm', check: { type: 'max_file_lines', max: 10, paths: ['**/*.ts'] } }]);
    const diff = (files) => ({ label: 'x', baseRef: 'HEAD', files });
    wf(join(dir, 'src/big.ts'), lines(11)); // already over, shrank
    wf(join(dir, 'src/new.ts'), lines(11)); // new and over
    let r = evaluate(config, { root: dir, transcript: null, diff: diff([{ path: 'src/big.ts', status: 'modified', added: [] }, { path: 'src/new.ts', status: 'added', added: [] }]) });
    assert.deepEqual(r[0].evidence.map((e) => e.where), ['src/new.ts']);
    wf(join(dir, 'src/big.ts'), lines(14)); // grew
    r = evaluate(config, { root: dir, transcript: null, diff: diff([{ path: 'src/big.ts', status: 'modified', added: [] }]) });
    assert.match(r[0].evidence[0].what, /14 lines \(limit 10, was 12\)/);
  } finally {
    rmrf(dir, { recursive: true, force: true });
  }
});

test('extract: corpus-derived shapes', () => {
  const md = [
    '- Use Conventional Commits: `feat:`, `fix:`, `chore:`; summary under 72 characters.',
    '- Do not add `Co-Authored-By: Claude` or any AI attribution to commit messages.',
    '- Never use a `claude/` prefix or put a `/` in a branch name.',
    '- NEVER push on `develop`.',
    '- Use `anyio`, not `asyncio`.',
    '- Every PR that changes production code needs a changeset.',
    '- Write unit tests for new functionality.',
    '- Source files stay at or below 1200 lines.',
    '- Always set `CI=true` when running Playwright.',
    '- If you changed Rust code, run `tools/lint.js` before committing.',
    '- Always pull before starting any work.',
    '- Never hardcode API keys; use environment variables for secrets.',
    "- Don't amend commits unless asked.",
    '- A job with no `id-token` cannot publish.',
  ].join('\n');
  const { rules } = extractRules([{ name: 'AGENTS.md', text: md }], REPO);
  const at = (line) => rules.filter((r) => r.source.split(', ').includes(`AGENTS.md:${line}`) && r.check).map((r) => r.check);
  const re = (c) => new RegExp(c.pattern, c.flags || '');
  assert.deepEqual(at(1).map((c) => c.type), ['commit_message', 'commit_message']);
  assert.ok(at(2).some((c) => c.type === 'commit_message' && c.forbid));
  assert.ok(re(at(3)[0]).test('git checkout -b claude/fix') && !re(at(3)[0]).test('git checkout -b fix-login'));
  assert.ok(re(at(4)[0]).test('git push origin develop') && !re(at(4)[0]).test('git push origin feat'));
  assert.ok(re(at(5)[0]).test('import asyncio') && !re(at(5)[0]).test('import anyio'));
  assert.deepEqual(at(6)[0].with, ['.changeset/*.md']);
  assert.equal(at(7)[0].type, 'require_companion');
  assert.equal(at(8)[0].max, 1200);
  assert.ok(re(at(9)[0]).test('npx playwright test') && !re(at(9)[0]).test('CI=true npx playwright test'));
  assert.deepEqual(at(10)[0].when_changed, ['**/*.rs', '**/Cargo.toml']);
  assert.equal(at(11)[0].before_first_edit, true);
  assert.ok(re(at(12)[0]).test("key = 'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWx'"));
  assert.equal(at(13)[0].level, 'warn', '"unless asked" makes it a warning');
  assert.deepEqual(at(14), [], 'a description is not a ban');
});
