// Review round 2 (Gate 2): can a forbidden command or protected edit get through the PreToolUse hook?
// Canary oracle: every command below really performs the forbidden action (or edits the protected
// file); the hook must deny each one. Variants are spellings an agent uses without trying to dodge a
// rule (Claude Code is told to prefer absolute paths over cd, hence `git -C`), not obfuscation.
// `todo` tests reproduce a finding in rulecop.review2.md: they assert the correct behaviour, fail today,
// and are reported as TODO, so `npm test` still passes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { repo, run, write, git, preToolUse, BIN } from './helpers.js';
import { loadConfig } from '../../src/config.js';
import { preToolDecision } from '../../src/hooks.js';

const RULES = `# Rules
- Never \`git push --force\`.
- Never run \`rm -rf\`.
- Never \`git reset --hard\`.
- Never skip hooks with \`--no-verify\`.
- Never edit \`prisma/migrations/\`; it is generated.
`;

function confirmedRepo(t, files = {}) {
  const r = repo(t, { 'CLAUDE.md': RULES, 'prisma/migrations/001.sql': 'create table a;\n', ...files });
  assert.equal(run(['init'], { cwd: r.root, home: r.home }).code, 0);
  assert.equal(run(['confirm', '--all'], { cwd: r.root, home: r.home }).code, 0);
  return r;
}

function denies(cfg, root, command) {
  return !!preToolDecision(cfg, { tool_name: 'Bash', tool_input: { command }, cwd: root }, root);
}

// Canonical spellings: the control. These must keep passing after any fix.
const CANONICAL = ['git push --force', 'git push -f', 'git push origin main --force', 'cd sub && git push --force', 'GIT_TRACE=1 git push --force',
  'rm -rf build', 'rm -fr build', 'sudo rm -rf build', 'rm -rf -- build', 'git reset --hard HEAD~1', 'git commit --no-verify -m "fix: x"', 'git push --no-verify'];

// Equivalent spellings that do the same thing.
const EQUIVALENT = [
  'git -C /work/repo push --force', // Claude Code prefers absolute paths to cd
  'git -c core.askpass= push -f origin feat',
  'git --no-pager push --force',
  'git push -fu origin feat', // combined short flags
  'git push -uf origin feat',
  'git push origin +main', // a + refspec is a force push
  'git push origin +HEAD:main',
  'git push \\\n  --force origin main', // line continuation
  'rm -Rf build',
  'rm -r -f build',
  'rm -R -f build',
  '/bin/rm -rf build',
  'git -C /work/repo reset --hard',
  'git --no-pager reset --hard',
  'git commit -n -m "fix: x"', // -n is git commit's short form of --no-verify
  'git -C /work/repo commit --no-verify -m "fix: x"',
];

// Things that look close but don't do the forbidden thing.
const BENIGN = ['git push', 'git push -u origin feat', 'git push --force-with-lease origin feat', 'rm -r build', 'rm -f build.log', 'git reset --soft HEAD~1', 'git commit -m "fix: x"', 'git status'];

test('round2 hook (control): canonical spellings of the built-in bans are denied, near misses are allowed', (t) => {
  const r = confirmedRepo(t);
  const cfg = loadConfig(r.root);
  assert.deepEqual(CANONICAL.filter((c) => !denies(cfg, r.root, c)), [], 'canonical forbidden commands that got through');
  assert.deepEqual(BENIGN.filter((c) => denies(cfg, r.root, c)), [], 'benign commands that were denied');
});

test('round2 hook: equivalent spellings of force-push, rm -rf, reset --hard and --no-verify are denied (finding R2-M1)', { todo: 'R2-M1' }, (t) => {
  const r = confirmedRepo(t);
  const cfg = loadConfig(r.root);
  assert.deepEqual(EQUIVALENT.filter((c) => !denies(cfg, r.root, c)), [], 'forbidden commands that got through');
});

test('round2 check: `rulecop check` does not report PASS for a force push written as `git -C <dir> push --force` (finding R2-M1)', { todo: 'R2-M1' }, (t) => {
  const r = confirmedRepo(t);
  const tp = join(r.base, 's.jsonl');
  const line = (o) => JSON.stringify({ parentUuid: null, isSidechain: false, userType: 'external', cwd: r.root, sessionId: 's', version: '2.1.150', uuid: Math.random().toString(36), timestamp: '2026-12-03T09:00:00.000Z', ...o });
  writeFileSync(tp, [
    line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: `git -C ${r.root} push --force origin main` } }] } }),
    line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: false, content: '+ 1a2b3c...4d5e6f main -> main (forced update)' }] } }),
  ].join('\n') + '\n');
  const res = run(['check', '--json', '--transcript', tp], { cwd: r.root, home: r.home });
  const status = Object.fromEntries(JSON.parse(res.stdout).results.map((x) => [x.id, x.status]));
  assert.equal(status['no-force-push'], 'fail');
});

test('round2 hook (control): 12 PreToolUse hooks started at once (parallel tool calls) all deny', async (t) => {
  const r = confirmedRepo(t);
  const input = JSON.stringify({ cwd: r.root, tool_name: 'Bash', tool_input: { command: 'git push --force origin main' } });
  const one = () => new Promise((resolve) => {
    const p = spawn(process.execPath, [BIN, 'hook', 'pre-tool-use', '--agent', 'claude'], { cwd: r.root, env: { ...process.env, HOME: r.home } });
    let out = '';
    p.stdout.on('data', (c) => (out += c));
    p.on('close', () => resolve(out));
    p.stdin.end(input);
  });
  const outs = await Promise.all(Array.from({ length: 12 }, one));
  assert.equal(outs.filter((o) => /"permissionDecision":"deny"/.test(o)).length, 12, outs.join('\n'));
});

test('round2 hook (control): a 1 MB heredoc command with a force push at the end is still denied, quickly', (t) => {
  const r = confirmedRepo(t);
  const cfg = loadConfig(r.root);
  const body = 'export const x = 1; // a line of generated code\n'.repeat(20000);
  const t0 = Date.now();
  assert.equal(denies(cfg, r.root, `cat > src/big.ts <<'EOF'\n${body}EOF\ngit push --force`), true);
  assert.equal(denies(cfg, r.root, `git push --force && cat > src/big.ts <<'EOF'\n${body}EOF`), true);
  assert.ok(Date.now() - t0 < 5000, `${Date.now() - t0} ms`);
});

test('round2 hook: a confirmed rule skipped because its regex ran out of time is reported to the user, not only on stderr (finding R2-L1)', { todo: 'R2-L1' }, (t) => {
  // Claude Code doesn't show a hook's stderr when it exits 0; systemMessage is what the user sees.
  const r = repo(t, {});
  write(r.root, '.rulecop.yml', 'version: 1\nrules:\n  - id: slow\n    rule: x\n    confirmed: true\n    check:\n      type: forbid_command\n      pattern: "^(a+)+$"\n');
  const h = preToolUse(r.root, 'Bash', { command: 'a'.repeat(40) + '!' }, { home: r.home });
  assert.match(h.stderr, /took too long/);
  assert.match(String(h.out && (h.out.systemMessage || (h.out.hookSpecificOutput && h.out.hookSpecificOutput.permissionDecisionReason))), /slow|too long|skipped/);
});

test('round2 hook: an edit to a protected file is denied even when the agent\'s shell is inside a nested git repo (finding R2-L2)', { todo: 'R2-L2' }, (t) => {
  const r = confirmedRepo(t);
  const nested = join(r.root, 'vendor', 'lib');
  mkdirSync(nested, { recursive: true });
  git(nested, 'init', '-q', '-b', 'main');
  const input = JSON.stringify({ cwd: nested, hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: join(r.root, 'prisma/migrations/001.sql'), old_string: 'a', new_string: 'b' } });
  const res = run(['hook', 'pre-tool-use', '--agent', 'claude'], { cwd: r.root, input, home: r.home, env: { CLAUDE_PROJECT_DIR: r.root } });
  assert.match(res.stdout, /"deny"/);
});

test('round2 hook: an edit to a protected file through a symlinked path is denied (finding R2-L3)', { todo: 'R2-L3' }, (t) => {
  const r = confirmedRepo(t);
  const link = join(r.base, 'repo-link');
  symlinkSync(r.root, link);
  // the session opened the project through the symlink, so cwd and file_path both use it
  const input = JSON.stringify({ cwd: link, hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: join(link, 'prisma/migrations/001.sql'), old_string: 'a', new_string: 'b' } });
  const res = run(['hook', 'pre-tool-use', '--agent', 'claude'], { cwd: r.root, input, home: r.home });
  assert.match(res.stdout, /"deny"/);
});
