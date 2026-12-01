import { readFileSync, statSync } from 'node:fs';
import { parseClaudeTranscript, findLatestClaudeTranscript, looksLikeClaude } from './claude.js';
import { parseCodexRollout, findLatestCodexRollout, looksLikeCodex } from './codex.js';

function firstObjects(path, n = 5) {
  const out = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (out.length >= n) break;
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // ignore
    }
  }
  return out;
}

/** Parse a transcript file, detecting Claude Code vs Codex from its contents. */
export function loadTranscript(path, agent = 'auto') {
  if (agent === 'claude') return { path, ...parseClaudeTranscript(path) };
  if (agent === 'codex') return { path, ...parseCodexRollout(path) };
  const head = firstObjects(path);
  if (looksLikeCodex(head) && !looksLikeClaude(head)) return { path, ...parseCodexRollout(path) };
  if (looksLikeClaude(head)) return { path, ...parseClaudeTranscript(path) };
  throw new Error(`could not tell what kind of transcript ${path} is (expected Claude Code JSONL or a Codex rollout)`);
}

/** Find the most recent session for this repo. agent: 'auto' | 'claude' | 'codex' */
export function findLatestTranscript(cwds, agent = 'auto', env = process.env) {
  const found = [];
  if (agent === 'auto' || agent === 'claude') {
    const p = findLatestClaudeTranscript(cwds, env);
    if (p) found.push({ path: p, agent: 'claude' });
  }
  if (agent === 'auto' || agent === 'codex') {
    const p = findLatestCodexRollout(cwds, env);
    if (p) found.push({ path: p, agent: 'codex' });
  }
  if (!found.length) return null;
  found.sort((a, b) => statSync(b.path).mtimeMs - statSync(a.path).mtimeMs);
  return found[0];
}
