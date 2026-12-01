#!/usr/bin/env node
// Builds a throwaway git repo that looks like a real project after an agent session:
// base files committed, the agent's edits in the working tree, and the session transcript
// (test/fixtures/claude-session.jsonl or codex-rollout.jsonl) with paths pointed at the repo.
// Used by the tests and by demo.tape. Usage: node scripts/make-demo.js <empty-dir>

import { cpSync, mkdirSync, readFileSync, writeFileSync, realpathSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures');

function git(cwd, ...args) {
  execFileSync('git', ['-c', 'user.name=Demo', '-c', 'user.email=demo@example.com', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    stdio: 'ignore',
  });
}

export function renderTranscript(name, repo) {
  const text = readFileSync(join(FIXTURES, name), 'utf8');
  return text.split('__REPO__').join(JSON.stringify(repo).slice(1, -1));
}

export function makeScenario(dir, { agentEdits = true } = {}) {
  mkdirSync(dir, { recursive: true });
  if (readdirSync(dir).length) throw new Error(`${dir} is not empty`);
  const repo = realpathSync(dir);
  cpSync(join(FIXTURES, 'repo'), repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'Invoice API');
  git(repo, 'checkout', '-q', '-b', 'feature/pdf-export');
  if (agentEdits) cpSync(join(FIXTURES, 'after'), repo, { recursive: true });
  const claude = join(repo, '..', `${repo.split(/[\\/]/).pop()}-session.jsonl`);
  const codex = join(repo, '..', `${repo.split(/[\\/]/).pop()}-rollout.jsonl`);
  writeFileSync(claude, renderTranscript('claude-session.jsonl', repo));
  writeFileSync(codex, renderTranscript('codex-rollout.jsonl', repo));
  return { repo, claudeTranscript: claude, codexTranscript: codex };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage: node scripts/make-demo.js <empty-dir>');
    process.exit(2);
  }
  if (existsSync(dir) && readdirSync(dir).length) {
    console.error(`${dir} is not empty`);
    process.exit(2);
  }
  const s = makeScenario(dir);
  console.log(`repo:       ${s.repo}\ntranscript: ${s.claudeTranscript}\ncodex:      ${s.codexTranscript}`);
}
