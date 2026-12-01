#!/usr/bin/env node
// Builds a throwaway git repo that looks like a real project after an agent session:
// base files committed, the agent's edits in the working tree, and the session transcript
// (test/fixtures/claude-session.jsonl or codex-rollout.jsonl) with paths pointed at the repo.
// Used by the tests and by demo.tape.
// Usage: node scripts/make-demo.js <empty-dir> [--home <dir>]
//   --home also copies the Claude Code session to <dir>/.claude/projects/<project>/<session>.jsonl,
//   where `rulecop check` finds it on its own. Point HOME at a temp dir; never at your real home.

import { cpSync, mkdirSync, readFileSync, writeFileSync, realpathSync, existsSync, readdirSync, copyFileSync } from 'node:fs';
import { encodeProjectDir } from '../src/transcripts/claude.js';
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
  const args = process.argv.slice(2);
  const hi = args.indexOf('--home');
  const home = hi === -1 ? null : args.splice(hi, 2)[1];
  const dir = args[0];
  if (!dir || (hi !== -1 && !home)) {
    console.error('usage: node scripts/make-demo.js <empty-dir> [--home <dir>]');
    process.exit(2);
  }
  if (existsSync(dir) && readdirSync(dir).length) {
    console.error(`${dir} is not empty`);
    process.exit(2);
  }
  const s = makeScenario(dir);
  console.log(`repo:       ${s.repo}\ntranscript: ${s.claudeTranscript}\ncodex:      ${s.codexTranscript}`);
  if (home) {
    const projectDir = join(home, '.claude', 'projects', encodeProjectDir(s.repo));
    mkdirSync(projectDir, { recursive: true });
    const dest = join(projectDir, '7d2f6a1e-3c4b-4e8a-9f51-2b6c0d9e1a77.jsonl');
    copyFileSync(s.claudeTranscript, dest);
    console.log(`session:    ${dest}`);
  }
}
