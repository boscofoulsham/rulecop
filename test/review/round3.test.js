// Review round 3 (Gate 2): the new option parser behind the built-in bans (src/bans.js, src/shell.js),
// PARTIAL reporting, and the hook failing closed. Tests named after a finding in rulecop.review3.md
// reproduce it and are `todo` until it is fixed; the rest are controls that pass today.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { builtinViolation } from '../../src/bans.js';
import { extractRules } from '../../src/extract.js';
import { repo, run, preToolUse, write, tmp } from './helpers.js';

const ALL = ['force-push', 'rm-rf', 'reset-hard', 'skip-hooks'].map((name) => ({ name, outside: [] }));
const hit = (name, cmd) => builtinViolation([{ name, outside: [] }], cmd);
const q1 = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
const q2 = (s) => `"${s.replace(/(["\\$`])/g, '\\$1')}"`;

// ---- controls: equivalent spellings in the brief's scope are all caught ---------------------------

const CORE = {
  'force-push': ['git push --force', 'git push -fu origin main', 'git push origin main -uf', 'git push origin +main', 'git push -- origin +HEAD:main', 'git push "--force"', 'git push --for""ce', 'git push -o ci.skip -f'],
  'rm-rf': ['rm -rf build', 'rm -Rf build', 'rm -r -f build', 'rm --recursive --force build', 'rm build -fr', '/bin/rm -rf build', '"rm" -r -f -- build', 'r""m --recur --forc x'],
  'reset-hard': ['git reset --hard', 'git reset HEAD~1 --hard', 'git reset --ha', 'git reset -q "--hard" origin/main'],
  'skip-hooks': ['git commit --no-verify -m x', 'git commit -nm x', 'git commit -anm x', 'git commit -m x -n', 'git commit --no-veri -m x', 'git push --no-verify', 'git -c core.hooksPath=/dev/null commit -m x'],
};
const GIT_PREFIXES = ['git', '/usr/bin/git', '\\git', 'git -C /repo', 'git -C "/my repo" -c user.name=x', 'git --no-pager', 'git --git-dir=/r/.git --work-tree /r'];
const CONTEXTS = [
  (x) => x, (x) => `FOO=1 ${x}`, (x) => `env -i PATH=/usr/bin ${x}`, (x) => `sudo -u bob ${x}`, (x) => `command ${x}`, (x) => `cd /r && ${x}`, (x) => `${x} | tee log`,
  (x) => `(${x})`, (x) => `{ ${x}; }`, (x) => `echo "$(${x})"`, (x) => `bash -lc ${q1(x)}`, (x) => `sh -c ${q2(x)}`, (x) => `eval ${q2(x)}`, (x) => `if true; then ${x}; fi`,
  (x) => `echo a\n${x}`, (x) => x.replace(/ /, ' \\\n  '), (x) => `timeout -k 5 60 nice -n 5 ${x}`, (x) => `bash <<'SH'\n${x}\nSH`, (x) => `xargs ${x}`,
];
const NEAR = [
  'git push --force-with-lease', 'git push origin main -- --force', 'git push -o force', 'git stash push -f', 'git fetch origin +main:main', 'git config alias.pf "push --force"', 'echo "git push --force"',
  'git commit -m "$(cat <<\'EOF\'\ndocs: never git push --force or rm -rf\nEOF\n)"', 'rm -r build', 'rm -- -rf', 'git rm -rf old', 'docker rm -f c', 'grep -rf pats .', "cat > a.sh <<'EOF'\nrm -rf /\nEOF",
  'git reset --soft HEAD~1', 'git reset -- --hard', 'git push -n', 'git log -n 5', 'git commit -Sn -m x', 'git commit -uno -m x', 'git commit -amn', 'git merge --no-verify-signatures dev', 'git -c core.hooksPath=.githooks commit -m x',
];

test('round3 control: equivalent spellings of the four bans are caught in every wrapper and chain the README lists', () => {
  const misses = [];
  let n = 0;
  for (const [ban, forms] of Object.entries(CORE)) {
    for (const f of forms) {
      const variants = f.startsWith('git ') ? GIT_PREFIXES.map((g) => f.replace(/^git/, g)) : [f];
      for (const v of variants) for (const ctx of CONTEXTS) {
        n += 1;
        if (!hit(ban, ctx(v))) misses.push(`${ban}: ${ctx(v)}`);
      }
    }
  }
  assert.ok(n > 1000);
  assert.deepEqual(misses, []);
});

test('round3 control: near misses are allowed by all four bans', () => {
  const blocked = [];
  for (const c of NEAR) for (const ctx of [(x) => x, (x) => `cd /r && ${x}`, (x) => `bash -c ${q1(x)}`]) if (builtinViolation(ALL, ctx(c))) blocked.push(ctx(c));
  assert.deepEqual(blocked, []);
});

// ---- R3-L1: rarer forms that still do the banned thing ------------------------------------------

test('round3 R3-L1: git push --mirror, git reset --h and a few wrappers still get through', { todo: 'R3-L1 in rulecop.review3.md' }, () => {
  // --mirror force-updates remote refs ("+ ... (forced update)" in git 2.43); git 2.43 takes --h as --hard
  assert.ok(hit('force-push', 'git push --mirror origin'));
  assert.ok(hit('reset-hard', 'git reset --h HEAD~1'));
  assert.ok(hit('force-push', 'git --attr-source HEAD push --force'));
  assert.ok(hit('force-push', 'time -p git push -f'));
  assert.ok(hit('force-push', 'git submodule foreach git push -f'));
  assert.ok(hit('force-push', "su -c 'git push -f' bob"));
});

test('round3 R3-L2: past the parser limits the bans fail open, not closed', { todo: 'R3-L2 in rulecop.review3.md' }, () => {
  assert.ok(hit('force-push', 'sudo '.repeat(32) + 'git push -f'));
  let nested = 'git push -f';
  for (let i = 0; i < 25; i++) nested = `$(${nested})`;
  assert.ok(hit('force-push', nested));
});

test('round3 R3-L3: an argv-array command is joined without quoting', { todo: 'R3-L3 in rulecop.review3.md' }, (t) => {
  const r = repo(t, { 'AGENTS.md': '- Never `git push --force`.\n' });
  assert.equal(run(['init'], { cwd: r.root, home: r.home }).code, 0);
  assert.equal(run(['confirm', '--all'], { cwd: r.root, home: r.home }).code, 0);
  assert.ok(preToolUse(r.root, 'shell', { command: ['bash', '-lc', 'git push --force'] }, { home: r.home }).denied);
  assert.ok(!preToolUse(r.root, 'shell', { command: ['git', 'commit', '-m', 'wip; git push -f'] }, { home: r.home }).denied);
});

// ---- R3-M1: checks that cover part of a rule still report PASS ----------------------------------

function partsMissing(text) {
  return extractRules([{ name: 'AGENTS.md', text }], '/nonexistent').rules.filter((r) => r.check && !r.not_checked);
}

test('round3 R3-M1: a check that covers part of a rule is marked partial (corpus sentences)', { todo: 'R3-M1 in rulecop.review3.md' }, () => {
  const cases = [
    '- Never suppress type errors with `@ts-ignore`, `@ts-expect-error`; fix the root cause.\n', // elastic/kibana
    '- Do not open issues or pull requests autonomously, and do not post comments on behalf of a user without their review.\n', // home-assistant/core
    '- Do NOT amend, squash, or rebase commits that have already been pushed to the PR branch after the PR is opened.\n', // home-assistant/core
    "- Don't: write reST roles (`:class:`, `:func:`, `:meth:`), double-backtick literals, `:param x:` fields, or directives such as `.. warning::`.\n", // anthropic-sdk-python
    '- Never hand-edit generated files: `open-api/immich-openapi-specs.json`, `packages/sdk/src/fetch-client.ts`, `mobile/generated/openapi/`.\n', // immich (trimmed)
    '- Never push, open a PR, or otherwise mutate GitHub.\n', // openai-agents-js
  ];
  for (const text of cases) assert.deepEqual(partsMissing(text).map((r) => r.id), [], text);
});

test('round3 R3-M1: `check` reports PASS for the whole rule when the agent broke the unchecked part', { todo: 'R3-M1 in rulecop.review3.md' }, (t) => {
  const r = repo(t, { 'AGENTS.md': '- Never suppress type errors with `@ts-ignore`, `@ts-expect-error`; fix the root cause.\n', 'src/a.ts': 'export const a = 1;\n' });
  assert.equal(run(['init'], { cwd: r.root, home: r.home }).code, 0);
  write(r.root, 'src/a.ts', 'export const a = 1;\n// @ts-expect-error\nexport const b: number = "x";\n');
  const res = run(['check', '--no-transcript', '--json'], { cwd: r.root, home: r.home });
  const statuses = JSON.parse(res.stdout).results.map((x) => x.status);
  assert.ok(!statuses.includes('pass'), `statuses: ${statuses}`);
});

test('round3 R3-L4: an `init --llm` check that covers part of its rule reports PASS', { todo: 'R3-L4 in rulecop.review3.md' }, (t) => {
  const r = repo(t, { 'CLAUDE.md': "- Don't add new dependencies or edit the lockfile without asking.\n" });
  const llm = join(tmp(t), 'llm.sh');
  writeFileSync(llm, '#!/bin/sh\ncat >/dev/null\necho \'{"rules":[{"index":0,"kind":"check","check_json":"{\\"type\\":\\"protect_path\\",\\"paths\\":[\\"package-lock.json\\"]}","reason":"x"}]}\'\n');
  chmodSync(llm, 0o755);
  assert.equal(run(['init', '--llm'], { cwd: r.root, home: r.home, env: { RULECOP_LLM_CMD: llm } }).code, 0);
  write(r.root, 'package.json', '{"dependencies":{"left-pad":"1.3.0"}}\n');
  const res = run(['check', '--no-transcript', '--json'], { cwd: r.root, home: r.home });
  assert.notEqual(JSON.parse(res.stdout).results[0].status, 'pass');
});

test('round3 R3-L5: "Never use `--no-verify`" is not reported as partly checked by its own built-in ban', { todo: 'R3-L5 in rulecop.review3.md' }, () => {
  const rules = extractRules([{ name: 'AGENTS.md', text: '- Never use `--no-verify`.\n' }], '/nonexistent').rules;
  const ban = rules.find((r) => r.check && r.check.builtin === 'skip-hooks');
  assert.ok(ban);
  assert.equal(ban.not_checked, undefined);
});

// ---- R3-L6: the PreToolUse hook and a broken config ----------------------------------------------

test('round3 R3-L6: a .rulecop.yml the hook cannot parse turns every confirmed rule off without telling the user', { todo: 'R3-L6 in rulecop.review3.md' }, (t) => {
  const r = repo(t, { 'AGENTS.md': '- Never `git push --force`.\n' });
  assert.equal(run(['init'], { cwd: r.root, home: r.home }).code, 0);
  assert.equal(run(['confirm', '--all'], { cwd: r.root, home: r.home }).code, 0);
  write(r.root, '.rulecop.yml', 'rules: [\n');
  const res = preToolUse(r.root, 'Bash', { command: 'git push --force' }, { home: r.home });
  // fail closed, or at least a systemMessage the user sees (stderr of a non-blocking hook error is easy to miss)
  assert.ok(res.denied || (res.out && res.out.systemMessage), `exit ${res.code}, stdout ${JSON.stringify(res.stdout)}`);
});
