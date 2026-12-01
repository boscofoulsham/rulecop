// Review (Gate 2): adversarial inputs from VERIFY.md — weird paths, spaces/unicode in filenames, empty repos,
// huge diffs, missing config, CRLF, concurrent and interrupted runs. `todo` tests reproduce findings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { repo, run, write, git, transcript, checkJson, BIN } from './helpers.js';

test('adversarial: a MODIFIED tracked file with a space in its name is still scanned (git adds a tab after such names in ---/+++ lines)', { todo: 'M5' }, (t) => {
  const r = repo(t, { 'CLAUDE.md': '- No `console.log` in src/.\n', 'src/my file.ts': 'export {};\n' });
  run(['init'], { cwd: r.root, home: r.home });
  write(r.root, 'src/my file.ts', 'export {};\nconsole.log(1);\n');
  const c = checkJson(r.root, r.home, ['--no-transcript']);
  assert.equal(c.status['no-console-log'], 'fail', 'console.log in "src/my file.ts" was missed');
});

test('adversarial: unicode file names (modified and new) are scanned', (t) => {
  const r = repo(t, { 'CLAUDE.md': '- No `console.log` in src/.\n', 'src/café.ts': 'export {};\n' });
  run(['init'], { cwd: r.root, home: r.home });
  write(r.root, 'src/café.ts', 'console.log(1);\n');
  write(r.root, 'src/新しい.ts', 'console.log(2);\n');
  const c = checkJson(r.root, r.home, ['--no-transcript']);
  const ev = c.report.results.find((x) => x.id === 'no-console-log').evidence.map((e) => e.where).sort();
  assert.deepEqual(ev, ['src/café.ts:1', 'src/新しい.ts:1']);
});

test('adversarial: moving a protected file out of its protected folder counts as touching it', { todo: 'L5' }, (t) => {
  const r = repo(t, { 'CLAUDE.md': '- Never edit `src/gen/`; it is generated.\n', 'src/gen/x.ts': 'export const x = 1;\n' });
  run(['init'], { cwd: r.root, home: r.home });
  git(r.root, 'mv', 'src/gen/x.ts', 'src/x.ts');
  const c = checkJson(r.root, r.home, ['--no-transcript']);
  assert.equal(c.code, 1, JSON.stringify(c.report.results));
});

test('adversarial: CRLF instruction files and CRLF source files', (t) => {
  const r = repo(t, { 'CLAUDE.md': '# Rules\r\n\r\n- Never use `any`.\r\n- Never `git push --force`.\r\n', 'src/a.ts': 'export {};\r\n' });
  const i = run(['init'], { cwd: r.root, home: r.home });
  assert.match(i.stdout, /2 checks/);
  write(r.root, 'src/a.ts', 'export {};\r\nconst x: any = 1;\r\n');
  assert.equal(checkJson(r.root, r.home, ['--no-transcript']).status['no-any'], 'fail');
});

test('adversarial: empty repo (no commits), no config, not a repo, no instruction files', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'rulecop-review-empty-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  git(base, 'init', '-q');
  let r = run(['check'], { cwd: base });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /run `rulecop init` first/);
  r = run(['init'], { cwd: base });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /no instruction files found/);
  write(base, 'AGENTS.md', '- Never use `any`.\n');
  write(base, 'a.ts', 'const x: any = 1;\n');
  assert.equal(run(['init'], { cwd: base }).code, 0);
  assert.equal(run(['check', '--no-transcript'], { cwd: base }).code, 1, 'untracked file in a repo with no commits is checked');
  assert.equal(run(['check', '--last-commit'], { cwd: base }).code, 2);
  r = run(['check'], { cwd: tmpdir() });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /not inside a git repository/);
});

test('adversarial: a diff bigger than 64 MB gives a clean error, not a stack trace', { todo: 'L6' }, (t) => {
  const r = repo(t, { 'CLAUDE.md': '- No `console.log` in src/.\n', 'src/big.js': 'x\n' });
  run(['init'], { cwd: r.root, home: r.home });
  write(r.root, 'src/big.js', 'const a = 1; // padding padding padding padding padding\n'.repeat(1300000));
  const c = run(['check', '--no-transcript'], { cwd: r.root, home: r.home });
  assert.doesNotMatch(c.stderr, /at \w+ \(file:/, c.stderr.slice(0, 300));
});

test('adversarial: a transcript still being written (partial last line) and a missing --transcript file', (t) => {
  const r = repo(t, { 'CLAUDE.md': '- Never `git push --force`.\n' });
  run(['init'], { cwd: r.root, home: r.home });
  const tp = transcript(join(r.base, 'live session.jsonl'), r.root, [{ bash: 'git push --force' }]);
  appendFileSync(tp, '{"type":"assistant","message":{"content":[{"type":"tool_u');
  const c = checkJson(r.root, r.home, ['--transcript', tp]);
  assert.equal(c.status['no-force-push'], 'fail');
  const m = run(['check', '--transcript', join(r.base, 'nope.jsonl')], { cwd: r.root, home: r.home });
  assert.equal(m.code, 2);
  assert.match(m.stderr, /transcript not found/);
});

test('adversarial: a malformed .rulecop.yml is a clean config error (exit 2) for check', (t) => {
  const r = repo(t, {});
  write(r.root, '.rulecop.yml', 'rules:\n  - id: a\n    check:\n      type: forbid_pattern\n      pattern: "(unclosed"\n');
  const c = run(['check'], { cwd: r.root, home: r.home });
  assert.equal(c.code, 2);
  assert.match(c.stderr, /bad regex/);
  assert.doesNotMatch(c.stderr, /at \w+ \(file:/);
});

test('adversarial: two concurrent `hook install --write` runs leave one valid copy of the hooks', async (t) => {
  const r = repo(t, {});
  write(r.root, '.claude/settings.json', '{"env":{"A":"1"}}\n');
  const once = () =>
    new Promise((res) => {
      const p = spawn(process.execPath, [BIN, 'hook', 'install', '--write'], { cwd: r.root, env: { ...process.env, HOME: r.home } });
      p.on('close', res);
    });
  await Promise.all([once(), once(), once()]);
  const s = JSON.parse(readFileSync(join(r.root, '.claude/settings.json'), 'utf8'));
  assert.equal(s.env.A, '1');
  assert.equal(s.hooks.PreToolUse.length, 1);
  assert.equal(s.hooks.Stop.length, 1);
});
