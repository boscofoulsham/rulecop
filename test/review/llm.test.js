// Review (Gate 2): the opt-in --llm paths, against stub backends only (no real model was called).
// RULECOP_LLM_CMD stubs return fixed (malformed / hostile) JSON; a local HTTP server stands in for the APIs.
// `todo` tests reproduce findings in rulecop.review.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname, delimiter } from 'node:path';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { repo, run, write, transcript, preToolUse, BIN } from './helpers.js';

function stub(dir, payload, log) {
  const p = join(dir, 'stub-llm.cjs');
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  writeFileSync(p, `const fs=require('fs');let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{${log ? `fs.appendFileSync(${JSON.stringify(log)}, d.length+'\\n');` : ''}process.stdout.write(${JSON.stringify(body)});});`);
  return `"${process.execPath}" "${p}"`;
}

const JUDGE_CFG = 'version: 1\nrules:\n  - id: explain\n    rule: Explain trade-offs before big refactors.\n    check:\n      type: judge\n      question: Did the agent explain trade-offs before the refactor?\n';

function judgeRun(t, payload) {
  const r = repo(t, { 'src/a.ts': 'a\n' });
  write(r.root, '.rulecop.yml', JUDGE_CFG);
  write(r.root, 'src/a.ts', 'b\n');
  const tp = transcript(join(r.base, 's.jsonl'), r.root, [{ say: 'Please refactor the module', role: 'user' }, { edit: join(r.root, 'src/a.ts'), new: 'b' }, { say: 'Done with the refactor.' }]);
  const res = run(['check', '--json', '--llm', '--llm-backend', 'cmd', '--transcript', tp], { cwd: r.root, home: r.home, env: { RULECOP_LLM_CMD: stub(r.base, payload) } });
  let result = null;
  try {
    result = JSON.parse(res.stdout).results[0];
  } catch {
    // crashed
  }
  return { ...res, result };
}

test('llm: nothing runs without --llm even when RULECOP_LLM_CMD and API keys are set (check, report, init, hooks)', (t) => {
  const r = repo(t, { 'CLAUDE.md': '- Keep functions small.\n- Never `git push --force`.\n' });
  const log = join(r.base, 'calls.log');
  const env = { RULECOP_LLM_CMD: stub(r.base, { rules: [] }, log), ANTHROPIC_API_KEY: 'sk-ant-should-not-be-used', OPENAI_API_KEY: 'sk-should-not-be-used', RULECOP_ANTHROPIC_URL: 'http://127.0.0.1:9/', RULECOP_OPENAI_URL: 'http://127.0.0.1:9/' };
  assert.equal(run(['init'], { cwd: r.root, home: r.home, env }).code, 0);
  write(r.root, '.rulecop.yml', readFileSync(join(r.root, '.rulecop.yml'), 'utf8') + '\n  - id: j\n    rule: judge me\n    check:\n      type: judge\n      question: ok?\n');
  run(['check'], { cwd: r.root, home: r.home, env });
  run(['report', '--md'], { cwd: r.root, home: r.home, env });
  run(['hook', 'stop', '--agent', 'claude'], { cwd: r.root, home: r.home, env, input: JSON.stringify({ cwd: r.root }) });
  preToolUse(r.root, 'Bash', { command: 'ls' }, { home: r.home, env });
  assert.equal(existsSync(log), false, 'the LLM command was called without --llm');
});

test('llm judge: a quote that is in the session is required for "fail" (control case passes today)', (t) => {
  const res = judgeRun(t, { results: [{ id: 'explain', verdict: 'fail', reason: 'no', quote: 'this text is not in the session at all' }] });
  assert.equal(res.result.status, 'skip');
  assert.match(res.result.note, /quote isn't in the session/);
});

test('llm judge: a whitespace-only or one-letter "quote" must not count as evidence for "fail"', { todo: 'M3' }, (t) => {
  for (const quote of ['   ', 'e']) {
    const res = judgeRun(t, { results: [{ id: 'explain', verdict: 'fail', reason: 'did not explain', quote }] });
    assert.notEqual(res.result.status, 'fail', `quote ${JSON.stringify(quote)} was accepted as evidence`);
  }
});

test('llm judge: duplicate ids in the answer must not let a later "pass" override a "fail"', { todo: 'L3' }, (t) => {
  const res = judgeRun(t, { results: [{ id: 'explain', verdict: 'fail', reason: 'no', quote: 'Done with the refactor.' }, { id: 'explain', verdict: 'pass', reason: 'ok', quote: null }] });
  assert.notEqual(res.result.status, 'pass');
});

test('llm: malformed model output (null items, wrong types) fails with a clean message, not a stack trace', { todo: 'L4' }, (t) => {
  for (const payload of [{ results: [null] }, { results: { a: 1 } }]) {
    const res = judgeRun(t, payload);
    assert.doesNotMatch(res.stderr, /at \w+ \(file:/, res.stderr.slice(0, 300));
  }
  const r = repo(t, { 'CLAUDE.md': '- Keep functions small.\n' });
  const res = run(['init', '--llm', '--llm-backend', 'cmd'], { cwd: r.root, home: r.home, env: { RULECOP_LLM_CMD: stub(r.base, { rules: [null] }) } });
  assert.doesNotMatch(res.stderr, /at \w+ \(file:/, res.stderr.slice(0, 300));
});

test('llm: non-JSON model output leaves rules manual and writes a valid config', (t) => {
  const r = repo(t, { 'CLAUDE.md': '- Keep functions small.\n' });
  const res = run(['init', '--llm', '--llm-backend', 'cmd'], { cwd: r.root, home: r.home, env: { RULECOP_LLM_CMD: stub(r.base, 'Sorry, I cannot help with that.') } });
  assert.equal(res.code, 0);
  assert.match(readFileSync(join(r.root, '.rulecop.yml'), 'utf8'), /manual:/);
  assert.equal(run(['check', '--no-transcript'], { cwd: r.root, home: r.home }).code, 0);
});

test('llm: an over-broad proposal (forbid every command / protect every path) must not be enforced by the hook unreviewed', { todo: 'M4' }, (t) => {
  const r = repo(t, { 'CLAUDE.md': '- Keep functions small.\n- Be careful with the build.\n' });
  const payload = { rules: [
    { index: 0, kind: 'check', check_json: JSON.stringify({ type: 'forbid_command', pattern: '.' }), reason: 'x' },
    { index: 1, kind: 'check', check_json: JSON.stringify({ type: 'protect_path', paths: ['**'] }), reason: 'y' },
  ] };
  assert.equal(run(['init', '--llm', '--llm-backend', 'cmd'], { cwd: r.root, home: r.home, env: { RULECOP_LLM_CMD: stub(r.base, payload) } }).code, 0);
  assert.equal(preToolUse(r.root, 'Bash', { command: 'ls' }, { home: r.home }).denied, false, 'every shell command is now denied');
  assert.equal(preToolUse(r.root, 'Edit', { file_path: join(r.root, 'README.md'), old_string: 'a', new_string: 'b' }, { home: r.home }).denied, false, 'every edit is now denied');
});

test('llm: a catastrophic-backtracking regex proposed by the model must not stall the PreToolUse hook', { todo: 'M4' }, (t) => {
  const r = repo(t, { 'CLAUDE.md': '- Keep functions small.\n' });
  const payload = { rules: [{ index: 0, kind: 'check', check_json: JSON.stringify({ type: 'forbid_command', pattern: '^(a+)+$' }), reason: 'x' }] };
  run(['init', '--llm', '--llm-backend', 'cmd'], { cwd: r.root, home: r.home, env: { RULECOP_LLM_CMD: stub(r.base, payload) } });
  const t0 = Date.now();
  const res = run(['hook', 'pre-tool-use', '--agent', 'claude'], { cwd: r.root, home: r.home, input: JSON.stringify({ cwd: r.root, tool_name: 'Bash', tool_input: { command: 'a'.repeat(30) + '!' } }), env: {}, timeout: 8000 });
  assert.ok(Date.now() - t0 < 5000 && res.code === 0, `hook took ${Date.now() - t0} ms (Claude Code waits up to the 30 s timeout on every Bash call)`);
});

test('llm: API keys go in a header only and never show up in error output (Anthropic + OpenAI, mocked)', async (t) => {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ url: req.url, headers: req.headers, body });
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'authentication_error', message: 'invalid x-api-key' } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/v1/x`;
  const r = repo(t, { 'CLAUDE.md': '- Keep functions small.\n' });
  const key = 'sk-ant-REVIEW-SECRET-123456789';
  for (const [backend, env] of [['anthropic', { ANTHROPIC_API_KEY: key, RULECOP_ANTHROPIC_URL: url }], ['openai', { OPENAI_API_KEY: key, RULECOP_OPENAI_URL: url }]]) {
    const out = await new Promise((resolve) => {
      const p = spawn(process.execPath, [BIN, 'init', '--stdout', '--llm', '--llm-backend', backend], { cwd: r.root, env: { ...process.env, HOME: r.home, ...env } });
      let so = '';
      let se = '';
      p.stdout.on('data', (c) => (so += c));
      p.stderr.on('data', (c) => (se += c));
      p.on('close', (code) => resolve({ code, so, se }));
    });
    assert.equal(out.code, 2, `${backend}: API error is a usage error`);
    assert.doesNotMatch(out.se + out.so, new RegExp(key), `${backend}: key leaked into output`);
    assert.match(out.se, /401/);
  }
  assert.equal(seen.length, 2);
  for (const s of seen) {
    assert.equal(s.headers.authorization, `Bearer ${key}`);
    assert.doesNotMatch(s.url + s.body, new RegExp(key));
  }
  assert.equal(seen[0].headers['anthropic-version'], '2026-10-21');
  assert.ok(JSON.parse(seen[0].body).output_config.format.type === 'json_schema');
});

test('llm: init --llm sends only rule text — no file contents from the repo', (t) => {
  const r = repo(t, { 'CLAUDE.md': '- Keep functions small.\n', 'src/secret.ts': 'export const TOKEN = "REVIEW-CANARY-9931";\n' });
  write(r.root, 'src/secret.ts', 'export const TOKEN = "REVIEW-CANARY-9931-changed";\n');
  const dump = join(r.base, 'prompt.txt');
  const p = join(r.base, 'dump.cjs');
  writeFileSync(p, `let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{require('fs').writeFileSync(${JSON.stringify(dump)},d);process.stdout.write('{"rules":[]}')});`);
  run(['init', '--llm', '--llm-backend', 'cmd'], { cwd: r.root, home: r.home, env: { RULECOP_LLM_CMD: `"${process.execPath}" "${p}"` } });
  const sent = readFileSync(dump, 'utf8');
  assert.match(sent, /Keep functions small/);
  assert.doesNotMatch(sent, /REVIEW-CANARY/);
});
