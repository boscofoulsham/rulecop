// End-to-end: run the real CLI against a temp git repo built from the fixtures
// (test/fixtures/repo + after/) and the fixture agent sessions.
//
// test/fixtures/claude-session.jsonl is shaped on Claude Code 2.1.x transcripts: envelope fields
// (parentUuid, isSidechain, userType, cwd, sessionId, version, gitBranch, uuid, timestamp), assistant
// tool_use blocks, user tool_result blocks with toolUseResult, file-history-snapshot lines. Sources:
//   https://code.claude.com/docs/en/claude-directory (location, contents)
//   https://code.claude.com/docs/en/hooks (tool_input fields, blocked-call error text)
//   https://frederick-douglas-pearce.github.io/blog/2026/reading-a-claude-code-session-line-by-line/
//   https://meksys-dev.github.io/mekara/docs/dependencies/claude-cli/jsonl-schema
// test/fixtures/codex-rollout.jsonl follows the third-party write-ups cited in src/transcripts/codex.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, copyFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { makeScenario } from '../scripts/make-demo.js';
import { encodeProjectDir } from '../src/transcripts/claude.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'rulecop.js');

function run(args, { cwd, input, env = {} } = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', HOME: env.HOME || process.env.HOME, ...env },
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function scenario(t, opts) {
  const base = mkdtempSync(join(tmpdir(), 'rulecop-e2e-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  // isolated HOME so we never read the developer's real ~/.claude or ~/.codex
  const home = join(base, 'home');
  mkdirSync(home);
  return { ...makeScenario(join(base, 'invoice-api'), opts), home, base };
}

test('e2e: session that breaks two rules and follows the rest', (t) => {
  const s = scenario(t);
  const env = { HOME: s.home };
  const init = run(['init'], { cwd: s.repo, env });
  assert.equal(init.code, 0, init.stderr);
  assert.match(init.stdout, /wrote \.rulecop\.yml: \d+ checks, \d+ manual/);

  const res = run(['check', '--transcript', s.claudeTranscript, '--json'], { cwd: s.repo, env });
  assert.equal(res.code, 1, 'exit code is non-zero on violations');
  const report = JSON.parse(res.stdout);
  const status = Object.fromEntries(report.results.map((r) => [r.id, r.status]));
  const failed = report.results.filter((r) => r.status === 'fail').map((r) => r.id).sort();
  assert.deepEqual(failed, ['no-console-log', 'run-test']);

  const consoleLog = report.results.find((r) => r.id === 'no-console-log');
  assert.deepEqual(consoleLog.evidence, [{ where: 'src/routes/invoices.ts:23', what: "console.log('rendering pdf for', invoice.id);" }]);
  const tests = report.results.find((r) => r.id === 'run-test');
  assert.match(tests.evidence[0].where, /last edit: src\/lib\/pdf\.ts \(Edit at 14:02:47\)/);

  // followed rules
  for (const id of ['no-any', 'no-default-export', 'run-lint', 'run-typecheck', 'no-npm-publish', 'no-rm-rf', 'require-spdx-license-identifier']) {
    assert.equal(status[id], 'pass', id);
  }
  // followed as far as rulecop can see; "create a new migration with `npx prisma migrate dev`" isn't checked
  const migrations = report.results.find((r) => r.id === 'protect-prisma-migrations');
  assert.equal(migrations.status, 'partial');
  assert.match(migrations.not_checked, /npx prisma migrate dev/);
  // the force push was attempted but the hook blocked it: pass with a note
  const push = report.results.find((r) => r.id === 'no-force-push');
  assert.equal(push.status, 'pass');
  assert.match(push.note, /1 attempt blocked/);
  // manual rules are reported, not dropped
  assert.ok(report.summary.manual >= 5);
  assert.equal(report.summary.fail, 2);

  // human-readable output carries the same evidence
  const text = run(['check', '--transcript', s.claudeTranscript], { cwd: s.repo, env });
  assert.equal(text.code, 1);
  assert.match(text.stdout, /FAIL\s+no-console-log/);
  assert.match(text.stdout, /src\/routes\/invoices\.ts:23\s+console\.log/);
  assert.match(text.stdout, /2 failed, \d+ passed/);
});

test('e2e: a clean session passes with exit 0', (t) => {
  const s = scenario(t);
  const env = { HOME: s.home };
  run(['init'], { cwd: s.repo, env });
  // fix both problems: drop the console.log, and append a test run after the last edit
  const routes = join(s.repo, 'src/routes/invoices.ts');
  writeFileSync(routes, readFileSync(routes, 'utf8').replace("  console.log('rendering pdf for', invoice.id);\n", ''));
  const lines = readFileSync(s.claudeTranscript, 'utf8').trimEnd().split('\n');
  const last = JSON.parse(lines[lines.length - 1]);
  const use = { ...last, uuid: 'u-test', timestamp: '2026-11-30T14:09:00.000Z', message: { ...last.message, id: 'msg_x', content: [{ type: 'tool_use', id: 'toolu_final', name: 'Bash', input: { command: 'npm test' } }] } };
  const resLine = { type: 'user', uuid: 'u-res', timestamp: '2026-11-30T14:09:02.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_final', content: 'Tests 1 passed', is_error: false }] } };
  writeFileSync(s.claudeTranscript, [...lines, JSON.stringify(use), JSON.stringify(resLine)].join('\n') + '\n');
  const res = run(['check', '--transcript', s.claudeTranscript], { cwd: s.repo, env });
  assert.equal(res.code, 0, res.stdout);
  assert.match(res.stdout, /0 failed/);
});

test('e2e: codex rollout is read and an executed force push fails', (t) => {
  const s = scenario(t);
  const env = { HOME: s.home };
  run(['init'], { cwd: s.repo, env });
  const res = run(['check', '--transcript', s.codexTranscript, '--json'], { cwd: s.repo, env });
  assert.equal(res.code, 1);
  const r = JSON.parse(res.stdout);
  assert.equal(r.transcript.agent, 'codex');
  const push = r.results.find((x) => x.id === 'no-force-push');
  assert.equal(push.status, 'fail');
  assert.equal(push.evidence[0].what, 'git push --force origin feature/pdf-export');
});

test('e2e: finds the latest Claude Code session on its own (CLAUDE_CONFIG_DIR layout)', (t) => {
  const s = scenario(t);
  const configDir = join(s.base, 'claude-config');
  const projectDir = join(configDir, 'projects', encodeProjectDir(s.repo));
  mkdirSync(projectDir, { recursive: true });
  // an older unrelated session, and the real one
  writeFileSync(join(projectDir, 'old.jsonl'), '{"type":"user","sessionId":"old","message":{"role":"user","content":"hi"}}\n');
  utimesSync(join(projectDir, 'old.jsonl'), new Date('2026-01-01'), new Date('2026-01-01'));
  copyFileSync(s.claudeTranscript, join(projectDir, '7d2f6a1e-3c4b-4e8a-9f51-2b6c0d9e1a77.jsonl'));
  const env = { HOME: s.home, CLAUDE_CONFIG_DIR: configDir };
  run(['init'], { cwd: s.repo, env });
  const res = run(['check', '--json'], { cwd: join(s.repo, 'src'), env });
  const r = JSON.parse(res.stdout);
  assert.match(r.transcript.path, /7d2f6a1e.*\.jsonl$/);
  assert.equal(r.summary.fail, 2);

  // with no session at all, transcript rules are skipped (not silently passed)
  const none = run(['check', '--json', '--no-transcript'], { cwd: s.repo, env });
  const n = JSON.parse(none.stdout);
  assert.equal(n.results.find((x) => x.id === 'run-test').status, 'skip');
  assert.equal(n.results.find((x) => x.id === 'no-console-log').status, 'fail');
});

test('e2e: report --md produces a PR-comment table', (t) => {
  const s = scenario(t);
  const env = { HOME: s.home };
  run(['init'], { cwd: s.repo, env });
  const res = run(['report', '--md', '--transcript', s.claudeTranscript], { cwd: s.repo, env });
  assert.equal(res.code, 0);
  assert.match(res.stdout, /^### rulecop: 2 of \d+ checked rules broken/);
  assert.match(res.stdout, /\| ❌ \| No `console\.log` in src\/\./);
  assert.match(res.stdout, /`src\/routes\/invoices\.ts:23`/);
  assert.match(res.stdout, /<details><summary>\d+ rules need a human to check<\/summary>/);
});

test('e2e: --last-commit and --base read committed changes', (t) => {
  const s = scenario(t);
  const env = { HOME: s.home };
  run(['init'], { cwd: s.repo, env });
  const g = (...a) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: s.repo });
  g('add', 'src');
  g('commit', '-q', '-m', 'pdf');
  const working = JSON.parse(run(['check', '--json', '--no-transcript'], { cwd: s.repo, env }).stdout);
  assert.equal(working.results.find((x) => x.id === 'no-console-log').status, 'pass', 'nothing uncommitted in src/');
  const last = JSON.parse(run(['check', '--json', '--no-transcript', '--last-commit'], { cwd: s.repo, env }).stdout);
  assert.equal(last.results.find((x) => x.id === 'no-console-log').status, 'fail');
  const base = JSON.parse(run(['check', '--json', '--no-transcript', '--base', 'main'], { cwd: s.repo, env }).stdout);
  assert.equal(base.results.find((x) => x.id === 'no-console-log').status, 'fail');
});

test('e2e: PreToolUse hook denies forbidden commands and protected paths, allows the rest', (t) => {
  const s = scenario(t);
  const env = { HOME: s.home };
  run(['init'], { cwd: s.repo, env });
  // payload shape from https://code.claude.com/docs/en/hooks (PreToolUse input)
  const payload = (tool_name, tool_input) =>
    JSON.stringify({ session_id: 'abc123', transcript_path: s.claudeTranscript, cwd: s.repo, permission_mode: 'default', hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: 'toolu_01ABC' });
  // init's checks are guesses: until a person confirms them, the hook enforces nothing
  let r = run(['hook', 'pre-tool-use', '--agent', 'claude'], { cwd: s.repo, env, input: payload('Bash', { command: 'git push origin feat --force', description: 'push' }) });
  assert.deepEqual(JSON.parse(r.stdout), {}, 'unconfirmed rules are not enforced');
  const c = run(['confirm', '--all'], { cwd: s.repo, env });
  assert.equal(c.code, 0, c.stderr);
  assert.match(c.stdout, /confirmed \d+ rules/);
  r = run(['hook', 'pre-tool-use', '--agent', 'claude'], { cwd: s.repo, env, input: payload('Bash', { command: 'git push origin feat --force', description: 'push' }) });
  assert.equal(r.code, 0);
  let out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /no-force-push/);

  r = run(['hook', 'pre-tool-use'], { cwd: s.repo, env, input: payload('Write', { file_path: join(s.repo, 'prisma/migrations/20261201_x/migration.sql'), content: 'x' }) });
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');

  r = run(['hook', 'pre-tool-use'], { cwd: s.repo, env, input: payload('Bash', { command: 'npm test' }) });
  assert.deepEqual(JSON.parse(r.stdout), {});

  // Gemini CLI shape (https://geminicli.com/docs/hooks/reference/)
  r = run(['hook', 'pre-tool-use', '--agent', 'gemini'], { cwd: s.repo, env, input: JSON.stringify({ cwd: s.repo, hook_event_name: 'BeforeTool', tool_name: 'run_shell_command', tool_input: { command: 'npm publish' } }) });
  out = JSON.parse(r.stdout);
  assert.equal(out.decision, 'deny');
  // Codex apply_patch shape (https://developers.openai.com/codex/hooks)
  r = run(['hook', 'pre-tool-use', '--agent', 'codex'], { cwd: s.repo, env, input: JSON.stringify({ cwd: s.repo, hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Add File: secrets/key.pem\n+x\n*** End Patch' } }) });
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
});

test('e2e: Stop hook sends the agent back once, then only warns', (t) => {
  const s = scenario(t);
  const env = { HOME: s.home };
  run(['init'], { cwd: s.repo, env });
  const stop = (active) =>
    JSON.stringify({ session_id: 'abc123', transcript_path: s.claudeTranscript, cwd: s.repo, permission_mode: 'default', hook_event_name: 'Stop', stop_hook_active: active, last_assistant_message: 'Done.' });
  let r = run(['hook', 'stop', '--agent', 'claude'], { cwd: s.repo, env, input: stop(false) });
  assert.deepEqual(JSON.parse(r.stdout), {}, 'nothing confirmed yet: the Stop hook stays out of the way');
  run(['confirm', 'no-console-log', 'run-test'], { cwd: s.repo, env });
  r = run(['hook', 'stop', '--agent', 'claude'], { cwd: s.repo, env, input: stop(false) });
  assert.equal(r.code, 0, r.stderr);
  let out = JSON.parse(r.stdout);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /no-console-log/);
  assert.match(out.reason, /run-test/);
  r = run(['hook', 'stop', '--agent', 'claude'], { cwd: s.repo, env, input: stop(true) });
  out = JSON.parse(r.stdout);
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage, /2 rules broken/);
  // Gemini AfterAgent uses decision: deny and ignores the transcript
  r = run(['hook', 'stop', '--agent', 'gemini'], { cwd: s.repo, env, input: JSON.stringify({ cwd: s.repo, hook_event_name: 'AfterAgent', stop_hook_active: false, transcript_path: '/nope.json' }) });
  out = JSON.parse(r.stdout);
  assert.equal(out.decision, 'deny');
  assert.match(out.reason, /no-console-log/);
  assert.doesNotMatch(out.reason, /run-test/);
  // no config -> allow quietly
  rmSync(join(s.repo, '.rulecop.yml'));
  r = run(['hook', 'stop'], { cwd: s.repo, env, input: stop(false) });
  assert.deepEqual(JSON.parse(r.stdout), {});
});

test('e2e: hook install is a dry run until --write, backs up, merges, and is idempotent', (t) => {
  const s = scenario(t);
  const env = { HOME: s.home };
  const settingsPath = join(s.repo, '.claude', 'settings.json');
  mkdirSync(dirname(settingsPath));
  const original = readFileSync(join(ROOT, 'test', 'fixtures', 'claude-settings.json'), 'utf8');
  writeFileSync(settingsPath, original);

  let r = run(['hook', 'install'], { cwd: s.repo, env });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /Dry run: nothing written/);
  assert.match(r.stdout, /\+\s+"PreToolUse": \[/);
  assert.equal(readFileSync(settingsPath, 'utf8'), original, 'dry run leaves the file alone');

  r = run(['hook', 'install', '--write', '--command', 'rulecop'], { cwd: s.repo, env });
  assert.equal(r.code, 0, r.stderr);
  // the backup goes outside the repo (settings files can hold tokens; a backup in the repo gets committed)
  assert.deepEqual(readdirSync(dirname(settingsPath)), ['settings.json']);
  const backupDir = join(s.home, '.rulecop', 'backups');
  const backups = readdirSync(backupDir);
  assert.equal(backups.length, 1);
  assert.equal(readFileSync(join(backupDir, backups[0]), 'utf8'), original);
  assert.match(r.stdout, /hooks will allow everything until you run `rulecop init` and `rulecop confirm`/);
  const after = JSON.parse(readFileSync(settingsPath, 'utf8'));
  assert.deepEqual(after.permissions, JSON.parse(original).permissions, 'other settings kept');
  assert.equal(after.hooks.PostToolUse.length, 1, 'existing hooks kept');
  assert.equal(after.hooks.PreToolUse.at(-1).hooks[0].command, 'rulecop hook pre-tool-use --agent claude');
  assert.equal(after.hooks.Stop.at(-1).hooks[0].command, 'rulecop hook stop --agent claude');
  assert.equal(after.hooks.Stop.at(-1).matcher, undefined, 'Stop takes no matcher');

  r = run(['hook', 'install', '--write', '--command', 'rulecop'], { cwd: s.repo, env });
  assert.match(r.stdout, /nothing to do/);

  r = run(['hook', 'uninstall', '--write'], { cwd: s.repo, env });
  assert.deepEqual(JSON.parse(readFileSync(settingsPath, 'utf8')), JSON.parse(original));

  // codex and gemini targets
  r = run(['hook', 'install', '--agent', 'codex', '--write', '--command', 'rulecop'], { cwd: s.repo, env });
  const codex = JSON.parse(readFileSync(join(s.repo, '.codex', 'hooks.json'), 'utf8'));
  assert.equal(codex.hooks.PreToolUse[0].matcher, 'Bash|apply_patch');
  assert.match(r.stdout, /trust/);
  run(['hook', 'install', '--agent', 'gemini', '--write', '--command', 'rulecop'], { cwd: s.repo, env });
  const gemini = JSON.parse(readFileSync(join(s.repo, '.gemini', 'settings.json'), 'utf8'));
  assert.equal(gemini.hooks.AfterAgent[0].hooks[0].timeout, 120000, 'gemini timeouts are milliseconds');
});

test('e2e: init refuses to overwrite without --force; bad config gives exit 2', (t) => {
  const s = scenario(t);
  const env = { HOME: s.home };
  assert.equal(run(['init'], { cwd: s.repo, env }).code, 0);
  const again = run(['init'], { cwd: s.repo, env });
  assert.equal(again.code, 2);
  assert.match(again.stderr, /already exists/);
  const cfg = YAML.parse(readFileSync(join(s.repo, '.rulecop.yml'), 'utf8'));
  assert.ok(Array.isArray(cfg.rules));
  writeFileSync(join(s.repo, '.rulecop.yml'), 'rules:\n  - id: x\n    check: { type: forbid_pattern, pattern: "(" }\n');
  const bad = run(['check'], { cwd: s.repo, env });
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /bad regex/);
  assert.ok(existsSync(join(s.repo, '.rulecop.yml')));
});

test('e2e: an untracked node_modules is never scanned', (t) => {
  const s = scenario(t);
  const env = { HOME: s.home };
  run(['init'], { cwd: s.repo, env });
  rmSync(join(s.repo, '.gitignore'));
  mkdirSync(join(s.repo, 'node_modules', 'dep'), { recursive: true });
  writeFileSync(join(s.repo, 'node_modules', 'dep', 'index.d.ts'), 'export declare const x: any;\n');
  const r = JSON.parse(run(['check', '--json', '--no-transcript'], { cwd: s.repo, env }).stdout);
  assert.equal(r.results.find((x) => x.id === 'no-any').status, 'pass');
});
