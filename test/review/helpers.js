// Shared helpers for the independent review tests (test/review/*.test.js).
// Builds throwaway git repos and Claude Code-shaped session transcripts, and runs the real CLI.
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const BIN = join(ROOT, 'bin', 'rulecop.js');

export function tmp(t, prefix = 'rulecop-review-') {
  const d = mkdtempSync(join(tmpdir(), prefix));
  if (t) t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

export function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

export function write(root, rel, text) {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
  return p;
}

/** A git repo with `files` committed as the base. */
export function repo(t, files = {}) {
  const base = tmp(t);
  const root = join(base, 'repo');
  mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'review@example.com');
  git(root, 'config', 'user.name', 'Review');
  git(root, 'config', 'commit.gpgsign', 'false');
  for (const [rel, text] of Object.entries(files)) write(root, rel, text);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base', '--allow-empty');
  const home = join(base, 'home');
  mkdirSync(home);
  return { base, root, home };
}

export function run(args, { cwd, input, env = {}, home, timeout = 60000 } = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', ...(home ? { HOME: home } : {}), ...env },
    timeout,
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

/**
 * Write a Claude Code-shaped transcript. steps: [{ bash, ok?, out? } | { edit: path, old?, new } | { write: path, content } | { say: text, role? }]
 * Line shape follows test/fixtures/claude-session.jsonl (assistant tool_use, user tool_result).
 */
export function transcript(path, cwd, steps) {
  const lines = [];
  let n = 0;
  const ts = () => new Date(Date.UTC(2026, 11, 1, 10, 0, n)).toISOString();
  const env = (o) => ({ parentUuid: null, isSidechain: false, userType: 'external', cwd, sessionId: 'review-session', version: '2.1.150', gitBranch: 'main', uuid: `u${n}`, timestamp: ts(), ...o });
  for (const s of steps) {
    n += 1;
    const id = `toolu_${n}`;
    if (s.say) {
      lines.push(env({ type: s.role || 'assistant', message: { role: s.role || 'assistant', content: s.role === 'user' ? s.say : [{ type: 'text', text: s.say }] } }));
      continue;
    }
    let block;
    if (s.bash !== undefined) block = { type: 'tool_use', id, name: 'Bash', input: { command: s.bash, description: 'x' } };
    else if (s.edit) block = { type: 'tool_use', id, name: 'Edit', input: { file_path: s.edit, old_string: s.old || 'x', new_string: s.new } };
    else if (s.write) block = { type: 'tool_use', id, name: 'Write', input: { file_path: s.write, content: s.content } };
    lines.push(env({ type: 'assistant', message: { role: 'assistant', content: [block] } }));
    n += 1;
    const ok = s.ok !== false;
    lines.push(env({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: !ok, content: s.out || (ok ? 'done' : 'Exit code 1\nfailed') }] } }));
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return path;
}

/** Run the PreToolUse hook the way Claude Code would and return the parsed decision. */
export function preToolUse(root, toolName, toolInput, { env = {}, home, args = [] } = {}) {
  const input = JSON.stringify({ session_id: 's', transcript_path: join(root, 'nope.jsonl'), cwd: root, hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: toolInput, tool_use_id: 't1' });
  const r = run(['hook', 'pre-tool-use', '--agent', 'claude', ...args], { cwd: root, input, env, home });
  let out = null;
  try {
    out = JSON.parse(r.stdout || 'null');
  } catch {
    out = null;
  }
  const denied = !!(out && out.hookSpecificOutput && out.hookSpecificOutput.permissionDecision === 'deny');
  return { ...r, out, denied, reason: denied ? out.hookSpecificOutput.permissionDecisionReason : null };
}

/** init from an instruction file, returning the parsed rules (via --stdout, so nothing else changes). */
export function initRules(root, home) {
  const r = run(['init', '--stdout'], { cwd: root, home });
  if (r.code !== 0) throw new Error(`init failed: ${r.stderr}`);
  return r.stdout;
}

export function checkJson(root, home, args = []) {
  const r = run(['check', '--json', ...args], { cwd: root, home });
  let report = null;
  try {
    report = JSON.parse(r.stdout);
  } catch {
    // leave null
  }
  return { ...r, report, status: report ? Object.fromEntries(report.results.map((x) => [x.id, x.status])) : {} };
}
