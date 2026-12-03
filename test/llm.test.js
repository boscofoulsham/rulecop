// --llm paths, with the LLM replaced by fakes: test/fake-llm/{claude,codex} on PATH,
// RULECOP_LLM_CMD, and a local HTTP server standing in for the Anthropic and OpenAI APIs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { makeScenario } from '../scripts/make-demo.js';
import { llmJson, judgeRules, pickBackend } from '../src/llm.js';
import { resolveHookCommand } from '../src/hooks.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'rulecop.js');
const FAKE = join(ROOT, 'test', 'fake-llm');

function setup(t) {
  const base = mkdtempSync(join(tmpdir(), 'rulecop-llm-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  mkdirSync(home);
  const s = makeScenario(join(base, 'invoice-api'));
  const log = join(base, 'llm.log');
  // PATH: fake CLIs first, then node itself (no real claude/codex can be reached)
  const env = { ...process.env, HOME: home, NO_COLOR: '1', FAKE_LLM_LOG: log, PATH: [FAKE, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) };
  delete env.ANTHROPIC_API_KEY;
  delete env.OPENAI_API_KEY;
  delete env.RULECOP_LLM_CMD;
  const run = (args, extra = {}) => {
    const r = spawnSync(process.execPath, [BIN, ...args], { cwd: s.repo, env: { ...env, ...extra }, encoding: 'utf8' });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  return { ...s, base, run, calls, env };
}

test('llm: nothing is sent without --llm, even with claude on PATH', (t) => {
  const s = setup(t);
  assert.equal(s.run(['init']).code, 0);
  const r = s.run(['check', '--transcript', s.claudeTranscript]);
  assert.equal(r.code, 1);
  assert.deepEqual(s.calls(), []);
  assert.match(s.run(['init', '--force']).stdout, /rulecop init --force --llm/, 'init points at --llm for manual rules');
});

test('llm: init --llm turns manual rules into reviewed proposals via claude -p', (t) => {
  const s = setup(t);
  const r = s.run(['init', '--llm']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /sends the text of \d+ rules the heuristics couldn't check to Claude Code \(claude -p\)\. No code or transcripts are sent/);
  const calls = s.calls();
  assert.equal(calls.length, 1);
  const a = calls[0].args;
  assert.equal(a[0], '-p');
  for (const flag of ['--output-format', '--json-schema', '--tools', '--strict-mcp-config', '--no-session-persistence']) assert.ok(a.includes(flag), flag);
  assert.equal(a[a.indexOf('--tools') + 1], '', 'no tools for the nested session');
  assert.equal(calls[0].disable, '1', 'rulecop hooks are off inside the nested session');
  assert.notEqual(calls[0].cwd, s.repo, 'nested session runs outside the repo');

  const cfg = YAML.parse(readFileSync(join(s.repo, '.rulecop.yml'), 'utf8'));
  const by = (re) => cfg.rules.find((x) => re.test(x.rule));
  const early = by(/early returns/);
  assert.equal(early.proposed_by, 'llm');
  assert.equal(early.check.type, 'judge');
  assert.match(early.check.question, /early returns/);
  const commit = by(/commit message/);
  assert.equal(commit.check.type, 'commit_message');
  assert.equal(commit.proposed_by, 'llm');
  const dep = by(/new dependency/);
  assert.match(dep.manual, /failed validation/, 'a broken proposal stays manual');
  assert.ok(!by(/Never use `any`/).proposed_by, 'heuristic checks are untouched');
  assert.match(r.stdout, /proposed by the LLM, review them/);
});

test('llm: judge rules skip without --llm; with it, fails need a real quote', (t) => {
  const s = setup(t);
  s.run(['init', '--llm']);
  const plain = JSON.parse(s.run(['check', '--json', '--transcript', s.claudeTranscript]).stdout);
  const judged = plain.results.filter((x) => x.type === 'judge');
  assert.ok(judged.length >= 2);
  for (const j of judged) {
    assert.equal(j.status, 'skip');
    assert.match(j.note, /needs --llm/);
  }
  const before = s.calls().length;
  const r = s.run(['check', '--json', '--llm', '--transcript', s.claudeTranscript]);
  assert.match(r.stderr, /sends \d+ judge rules, a session excerpt and the diff \(\d+ KB\)/);
  assert.equal(s.calls().length, before + 1);
  const res = JSON.parse(r.stdout);
  const early = res.results.find((x) => x.type === 'judge' && /early returns/.test(x.rule));
  assert.equal(early.status, 'fail');
  assert.match(early.evidence[0].where, /import PDFDocument from 'pdfkit'/);
  const unsure = res.results.find((x) => x.type === 'judge' && /unsure/.test(x.rule));
  assert.equal(unsure.status, 'skip', 'quote not in the session -> not a failure');
  assert.match(unsure.note, /quote isn't in the session/);
});

test('llm: codex exec backend and RULECOP_LLM_CMD backend', (t) => {
  const s = setup(t);
  let r = s.run(['init', '--llm', '--llm-backend', 'codex']);
  assert.equal(r.code, 0, r.stderr);
  const c = s.calls().at(-1);
  assert.equal(c.bin, 'codex');
  for (const flag of ['exec', '--ephemeral', '--sandbox', 'read-only', '--output-schema', '-o']) assert.ok(c.args.includes(flag), flag);
  assert.ok(YAML.parse(readFileSync(join(s.repo, '.rulecop.yml'), 'utf8')).rules.some((x) => x.proposed_by === 'llm'));

  const script = join(s.base, 'fake-cmd.cjs');
  writeFileSync(script, `const {respond}=require(${JSON.stringify(join(FAKE, 'respond.cjs'))});const i=require('fs').readFileSync(0,'utf8');process.stdout.write('Sure:\\n\`\`\`json\\n'+JSON.stringify(respond(i))+'\\n\`\`\`');`);
  r = s.run(['init', '--force', '--llm'], { RULECOP_LLM_CMD: `"${process.execPath}" "${script}"` });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /RULECOP_LLM_CMD/);
  assert.ok(YAML.parse(readFileSync(join(s.repo, '.rulecop.yml'), 'utf8')).rules.some((x) => x.proposed_by === 'llm'));
});

test('llm: no backend available gives a clear error, not a stack trace', (t) => {
  assert.throws(() => pickBackend('auto', { PATH: '' }), /needs one of: the claude or codex CLI/);
  assert.throws(() => pickBackend('anthropic', { PATH: '' }), /needs ANTHROPIC_API_KEY/);
  assert.throws(() => pickBackend('codex', { PATH: '' }), /needs the codex CLI on PATH/);
  const s = setup(t);
  const empty = join(s.base, 'empty-path');
  mkdirSync(empty);
  const r = s.run(['init', '--llm'], { PATH: empty });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /^rulecop: --llm needs one of/);
  assert.doesNotMatch(r.stderr, /\n\s+at /);
  assert.ok(!existsSync(join(s.repo, '.rulecop.yml')), 'nothing written when --llm fails');
});

async function mockServer(t, handler) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      requests.push({ url: req.url, headers: req.headers, body: JSON.parse(body) });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(handler(JSON.parse(body))));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

test('llm: Anthropic and OpenAI API request shapes', async (t) => {
  const { respond } = await import(join(FAKE, 'respond.cjs'));
  const anth = await mockServer(t, (b) => ({ content: [{ type: 'text', text: JSON.stringify(respond(b.messages[0].content)) }] }));
  const env = { ANTHROPIC_API_KEY: 'test-key', RULECOP_ANTHROPIC_URL: `${anth.url}/v1/messages` };
  const schema = { type: 'object', properties: { rules: { type: 'array' } }, required: ['rules'] };
  const out = await llmJson({ backend: 'anthropic', instruction: 'You turn rules into checks', data: '0. Use early returns.', schema, env });
  assert.equal(out.rules[0].kind, 'judge');
  const req = anth.requests[0];
  assert.equal(req.headers.authorization, 'Bearer test-key');
  assert.ok(req.headers['anthropic-version']);
  assert.equal(req.body.model, 'claude-haiku-5-5');
  assert.equal(req.body.output_config.format.type, 'json_schema');

  const oai = await mockServer(t, (b) => ({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(respond(b.input[0].content)) }] }] }));
  const out2 = await llmJson({ backend: 'openai', instruction: 'You turn rules into checks', data: '0. Use early returns.', schema, env: { OPENAI_API_KEY: 'k', RULECOP_OPENAI_URL: `${oai.url}/v1/responses` } });
  assert.equal(out2.rules[0].kind, 'judge');
  assert.equal(oai.requests[0].body.text.format.type, 'json_schema');
  assert.equal(oai.requests[0].body.text.format.strict, true);
});

test('llm: judgeRules downgrades a fail whose quote is invented', async (t) => {
  const { respond } = await import(join(FAKE, 'respond.cjs'));
  const srv = await mockServer(t, (b) => ({ content: [{ type: 'text', text: JSON.stringify(respond(b.messages[0].content)) }] }));
  const rules = [
    { id: 'a', text: 'Use early returns', check: { type: 'judge', question: 'Did it use early returns?' } },
    { id: 'b', text: 'Ask when unsure', check: { type: 'judge', question: 'When unsure did it ask?' } },
  ];
  const evidence = "SESSION\n[Write] src/lib/pdf.ts: import PDFDocument from 'pdfkit';";
  const v = await judgeRules(rules, evidence, { backend: 'anthropic', env: { ANTHROPIC_API_KEY: 'x', RULECOP_ANTHROPIC_URL: srv.url } });
  assert.equal(v.get('a').verdict, 'fail');
  assert.equal(v.get('b').verdict, 'unclear');
});

test('hook install prefers a local install, then a global one, then npx', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'rulecop-hookcmd-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'proj');
  mkdirSync(root);
  const globalBin = join(base, 'global-bin');
  mkdirSync(globalBin);
  const npxBin = join(base, '.npm', '_npx', 'abc', 'node_modules', '.bin');
  mkdirSync(npxBin, { recursive: true });
  writeFileSync(join(npxBin, 'rulecop'), '');
  // only npx's temp dir: falls back to npx
  let r = resolveHookCommand('claude', root, { version: '0.1.0', env: { PATH: npxBin } });
  assert.equal(r.kind, 'npx');
  assert.equal(r.command, 'npx -y rulecop@0.1.0');
  // a global install
  writeFileSync(join(globalBin, 'rulecop'), '#!/bin/sh\n');
  chmodSync(join(globalBin, 'rulecop'), 0o755);
  r = resolveHookCommand('claude', root, { version: '0.1.0', env: { PATH: [npxBin, globalBin].join(delimiter) } });
  assert.equal(r.kind, 'global');
  assert.equal(r.command, `"${join(globalBin, 'rulecop')}"`);
  // a local install wins, written relative to each agent's project dir
  mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true });
  writeFileSync(join(root, 'node_modules', '.bin', 'rulecop'), '');
  assert.equal(resolveHookCommand('claude', root, { env: { PATH: globalBin } }).command, '"${CLAUDE_PROJECT_DIR}/node_modules/.bin/rulecop"');
  assert.equal(resolveHookCommand('codex', root, { env: { PATH: globalBin } }).command, '"$(git rev-parse --show-toplevel)/node_modules/.bin/rulecop"');
  assert.equal(resolveHookCommand('gemini', root, { env: { PATH: globalBin } }).command, '"$GEMINI_PROJECT_DIR/node_modules/.bin/rulecop"');
  // user-scope settings must not point into one project's node_modules
  assert.equal(resolveHookCommand('claude', root, { scope: 'user', env: { PATH: globalBin } }).kind, 'global');
});

test('hooks do nothing inside rulecop\'s own nested LLM session', (t) => {
  const s = setup(t);
  s.run(['init']);
  const input = JSON.stringify({ cwd: s.repo, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push --force' } });
  const r = spawnSync(process.execPath, [BIN, 'hook', 'pre-tool-use'], { cwd: s.repo, input, encoding: 'utf8', env: { ...s.env, RULECOP_DISABLE_HOOKS: '1' } });
  assert.deepEqual(JSON.parse(r.stdout), {});
});
