// Review (Gate 2): hook install / uninstall / runtime. Formats checked against
// https://code.claude.com/docs/en/hooks, https://developers.openai.com/codex/hooks (learn.chatgpt.com/docs/hooks)
// and https://geminicli.com/docs/hooks/reference/ on 2026-12-01.
// The former `todo` tests reproduce findings in rulecop.review.md; they now pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, readdirSync, existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { repo, run, write, preToolUse, BIN } from './helpers.js';

function withConfig(t, yaml, files = {}) {
  const r = repo(t, files);
  write(r.root, '.rulecop.yml', yaml);
  return r;
}

// ---- runtime: never blocks unexpectedly ---------------------------------------------

test('hook: a warn-level forbid_command ("reported but never fails the run") must not be hard-denied by PreToolUse', (t) => {
  const r = repo(t, { 'AGENTS.md': '- Do not run `npm run build` to verify changes unless explicitly asked.\n', 'package.json': '{"scripts":{"build":"tsc"}}' });
  run(['init'], { cwd: r.root, home: r.home });
  assert.match(readFileSync(join(r.root, '.rulecop.yml'), 'utf8'), /level: warn/);
  // even a person can't confirm a warn rule into a blocking one without changing its level
  const c = run(['confirm', 'no-npm-run-build'], { cwd: r.root, home: r.home });
  assert.equal(c.code, 2);
  assert.match(c.stderr, /level: warn/);
  // and a hand-set confirmed: true on a warn rule still doesn't block
  const yml = readFileSync(join(r.root, '.rulecop.yml'), 'utf8').replace(/(\n    source: [^\n]+)/, '$1\n    confirmed: true');
  write(r.root, '.rulecop.yml', yml);
  const h = preToolUse(r.root, 'Bash', { command: 'npm run build' }, { home: r.home });
  assert.equal(h.denied, false, 'warn-level rules should not block');
});

test('hook: protect_path with only_new_files must not block edits to EXISTING files in PreToolUse', (t) => {
  const r = withConfig(t, 'version: 1\nrules:\n  - id: no-new-changeset\n    rule: Do not add changeset files.\n    confirmed: true\n    check:\n      type: protect_path\n      only_new_files: true\n      paths: [".changeset/*.md"]\n', { '.changeset/old.md': 'x\n' });
  const h = preToolUse(r.root, 'Edit', { file_path: join(r.root, '.changeset/old.md'), old_string: 'x', new_string: 'y' }, { home: r.home });
  assert.equal(h.denied, false, 'editing an existing file is allowed by only_new_files');
  const w = preToolUse(r.root, 'Write', { file_path: join(r.root, '.changeset/new-thing.md'), content: 'y' }, { home: r.home });
  assert.equal(w.denied, true, 'adding a new one is still blocked');
});

test('hook: PreToolUse never exits 2 (which Claude Code treats as a block) on bad input or bad config', (t) => {
  const r = withConfig(t, 'version: 1\nrules:\n  - id: x\n    check:\n      type: forbid_command\n      pattern: "("\n');
  for (const input of ['', 'not json', '{"tool_name":"Bash","tool_input":{"command":"ls"}}', JSON.stringify({ cwd: r.root, tool_name: 'Bash', tool_input: { command: 'ls' } })]) {
    const res = run(['hook', 'pre-tool-use', '--agent', 'claude'], { cwd: r.root, input, home: r.home });
    assert.notEqual(res.code, 2, `input ${JSON.stringify(input).slice(0, 40)} -> exit 2 would block the tool call`);
  }
  write(r.root, '.rulecop.yml', ': : not yaml [');
  const res = run(['hook', 'stop', '--agent', 'claude'], { cwd: r.root, input: JSON.stringify({ cwd: r.root }), home: r.home });
  assert.notEqual(res.code, 2);
});

test('hook: Stop never blocks twice in a row (stop_hook_active) and blocks once for a fixable failure', (t) => {
  const r = withConfig(t, 'version: 1\nrules:\n  - id: gen\n    rule: never edit gen\n    confirmed: true\n    check:\n      type: protect_path\n      paths: ["gen/**"]\n', { 'gen/a.ts': 'a\n' });
  write(r.root, 'gen/a.ts', 'b\n');
  const first = run(['hook', 'stop', '--agent', 'claude'], { cwd: r.root, input: JSON.stringify({ cwd: r.root, stop_hook_active: false }), home: r.home });
  assert.equal(JSON.parse(first.stdout).decision, 'block');
  const second = run(['hook', 'stop', '--agent', 'claude'], { cwd: r.root, input: JSON.stringify({ cwd: r.root, stop_hook_active: true }), home: r.home });
  const out = JSON.parse(second.stdout);
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage, /gen/);
  const codex = run(['hook', 'stop', '--agent', 'codex'], { cwd: r.root, input: JSON.stringify({ cwd: r.root, stop_hook_active: false }), home: r.home });
  assert.equal(JSON.parse(codex.stdout).decision, 'block', 'Codex Stop: decision block + reason');
  const gem = run(['hook', 'stop', '--agent', 'gemini'], { cwd: r.root, input: JSON.stringify({ cwd: r.root, stop_hook_active: false }), home: r.home });
  assert.equal(JSON.parse(gem.stdout).decision, 'deny', 'Gemini AfterAgent: decision deny + reason');
});

test('hook: output shapes match the agents\' docs (Claude/Codex hookSpecificOutput deny, Gemini decision deny/allow)', (t) => {
  const r = withConfig(t, 'version: 1\nrules:\n  - id: nf\n    rule: no force push\n    confirmed: true\n    check:\n      type: forbid_command\n      pattern: "git push --force"\n');
  for (const agent of ['claude', 'codex']) {
    const res = run(['hook', 'pre-tool-use', '--agent', agent], { cwd: r.root, input: JSON.stringify({ cwd: r.root, tool_name: 'Bash', tool_input: { command: 'git push --force' } }), home: r.home });
    const o = JSON.parse(res.stdout).hookSpecificOutput;
    assert.equal(o.hookEventName, 'PreToolUse');
    assert.equal(o.permissionDecision, 'deny');
    assert.ok(o.permissionDecisionReason.length > 0);
  }
  const g = run(['hook', 'pre-tool-use', '--agent', 'gemini'], { cwd: r.root, input: JSON.stringify({ cwd: r.root, tool_name: 'run_shell_command', tool_input: { command: 'git push --force' } }), home: r.home });
  assert.equal(JSON.parse(g.stdout).decision, 'deny');
  const ok = run(['hook', 'pre-tool-use', '--agent', 'gemini'], { cwd: r.root, input: JSON.stringify({ cwd: r.root, tool_name: 'run_shell_command', tool_input: { command: 'ls' } }), home: r.home });
  assert.equal(JSON.parse(ok.stdout).decision, 'allow');
});

test('hook: PreToolUse answers quickly (< 2 s) so it does not slow every tool call', (t) => {
  const r = withConfig(t, 'version: 1\nrules:\n  - id: nf\n    check:\n      type: forbid_command\n      pattern: "git push --force"\n');
  const t0 = Date.now();
  preToolUse(r.root, 'Bash', { command: 'ls' }, { home: r.home });
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
});

// ---- install / uninstall ----------------------------------------------------------------

test('hook: a missing local install gives a clear rulecop error, not a bare shell "not found" (teammate clones a repo with the committed hook)', (t) => {
  const r = repo(t, { 'CLAUDE.md': '- Never `git push --force`.\n' });
  mkdirSync(join(r.root, 'node_modules', '.bin'), { recursive: true });
  symlinkSync(BIN, join(r.root, 'node_modules', '.bin', 'rulecop'));
  run(['hook', 'install', '--write'], { cwd: r.root, home: r.home });
  const cmd = JSON.parse(readFileSync(join(r.root, '.claude/settings.json'), 'utf8')).hooks.PreToolUse[0].hooks[0].command;
  const clone = repo(t, {}); // same settings, no node_modules
  const p = spawnSync('sh', ['-c', cmd], { input: '{}', env: { ...process.env, CLAUDE_PROJECT_DIR: clone.root }, encoding: 'utf8' });
  assert.notEqual(p.status, 2, 'must stay non-blocking');
  assert.match(p.stderr, /rulecop.*(npm i|install)/i, `stderr was: ${p.stderr.trim()}`);
});

test('hook: install + uninstall keeps every other setting and hook; running install twice changes nothing', (t) => {
  const r = repo(t, {});
  const orig = {
    permissions: { allow: ['Bash(npm test)'] },
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: './mine.sh' }] }],
      PostToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'prettier --write "$FILE"' }] }],
      Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }],
    },
    env: { A: '1' },
  };
  write(r.root, '.claude/settings.json', JSON.stringify(orig, null, 2) + '\n');
  assert.equal(run(['hook', 'install', '--write'], { cwd: r.root, home: r.home }).code, 0);
  const once = readFileSync(join(r.root, '.claude/settings.json'), 'utf8');
  assert.match(run(['hook', 'install', '--write'], { cwd: r.root, home: r.home }).stdout, /nothing to do/);
  assert.equal(readFileSync(join(r.root, '.claude/settings.json'), 'utf8'), once);
  const installed = JSON.parse(once);
  assert.equal(installed.hooks.PreToolUse.length, 2);
  assert.equal(installed.hooks.Stop.length, 2);
  assert.equal(run(['hook', 'uninstall', '--write'], { cwd: r.root, home: r.home }).code, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(r.root, '.claude/settings.json'), 'utf8')), orig);
});

test('hook: uninstall after installing into a NEW file leaves nothing behind (no `{}` file, no backups in .claude/)', (t) => {
  const r = repo(t, {});
  run(['hook', 'install', '--write'], { cwd: r.root, home: r.home });
  run(['hook', 'uninstall', '--write'], { cwd: r.root, home: r.home });
  const left = existsSync(join(r.root, '.claude')) ? readdirSync(join(r.root, '.claude')) : [];
  assert.deepEqual(left, []);
});

test('hook: an odd but valid settings.json ("PreToolUse" as an object) gets a clean error, not a stack trace', (t) => {
  const r = repo(t, {});
  write(r.root, '.claude/settings.json', JSON.stringify({ hooks: { PreToolUse: { matcher: 'Bash' } } }));
  const res = run(['hook', 'install'], { cwd: r.root, home: r.home });
  assert.doesNotMatch(res.stderr, /at \w+ \(file:/, res.stderr);
});

test('hook: invalid JSON in settings.json is refused and left untouched', (t) => {
  const r = repo(t, {});
  write(r.root, '.claude/settings.json', '{ "hooks": ');
  const res = run(['hook', 'install', '--write'], { cwd: r.root, home: r.home });
  assert.equal(res.code, 2);
  assert.equal(readFileSync(join(r.root, '.claude/settings.json'), 'utf8'), '{ "hooks": ');
});
