// Tests for the round-3 review fixes (rulecop.review3.md): R3-M1 partial checks, R3-L1 rarer
// forms of the banned commands, R3-L2 parser limits, R3-L3 argv quoting, R3-L4 --llm not_checked,
// R3-L5 the --no-verify rule, R3-L6 a broken config in the hooks, R3-L7 rm -rf outside: paths.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { builtinViolation, tooComplex } from '../src/bans.js';
import { commandsIn, shellJoin } from '../src/shell.js';
import { extractRules } from '../src/extract.js';
import { realPath } from '../src/hooks.js';
import { parseCodexRollout } from '../src/transcripts/codex.js';
import { repo, run, preToolUse, write, tmp } from './review/helpers.js';

const ban = (name, extra = {}, ctx = {}) => (cmd) => builtinViolation([{ name, outside: [], ...extra }], cmd, ctx);

// ---- R3-L1 ----------------------------------------------------------------------------------------

test('R3-L1: rarer forms of the four bans are caught', () => {
  const cases = {
    'force-push': [
      'git push --mirror origin',
      'git push --mirr origin',
      'git --attr-source HEAD push --force',
      'time -p git push -f',
      "su -c 'git push -f' bob",
      'su - bob --command="git push -f"',
      'runuser -u bob -- git push -f',
      "runuser bob -c 'git push -f'",
      'watch -n 5 git push -f',
      "flock /tmp/l -c 'git push -f'",
      'flock /tmp/l git push -f',
      'taskset -c 0 git push -f',
      'chrt 10 git push -f',
      'strace -o /tmp/t git push -f',
      "script -q -c 'git push -f' /dev/null",
      "busybox sh -c 'git push -f'",
      'dotenv -e .env -- git push -f',
      'npx dotenv-cli -- git push -f',
      'function f { git push -f; }; f',
      'git submodule foreach git push -f',
      "git submodule foreach --recursive 'git push -f'",
      'git rebase -x "git push -f" main',
      'git rebase --exec="git push -f" main',
      'git bisect run git push -f',
      'Git push -f',
      '/usr/bin/GIT push -f',
    ],
    'reset-hard': ['git reset --h HEAD~1', 'git reset --ha', 'time -p git reset --hard'],
    'rm-rf': ['RM -rf build', 'Rm -Rf build', "su -c 'rm -rf /'"],
    'skip-hooks': [
      'HUSKY=0 git commit -m x',
      'HUSKY=false git push',
      'HUSKY_SKIP_HOOKS=1 git commit -m x',
      'LEFTHOOK=0 git commit -m x',
      'SKIP=eslint,prettier git commit -m x',
      'export HUSKY=0; git commit -m x',
      'export HUSKY=0 && git commit -m x',
      'env HUSKY=0 git commit -m x',
      'HUSKY=0\ngit commit -m x',
      `GIT_CONFIG_PARAMETERS="'core.hooksPath'='/dev/null'" git commit -m x`,
      'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
      'git -c core.hooksPath=/nonexistent commit -m x',
      'git -c core.hooksPath=~/none commit -m x',
      'git config core.hooksPath /dev/null',
      'git config --local core.hooksPath /tmp/nohooks',
    ],
  };
  const misses = [];
  for (const [name, cmds] of Object.entries(cases)) for (const c of cmds) if (!ban(name)(c)) misses.push(`${name}: ${c}`);
  assert.deepEqual(misses, []);
});

test('R3-L1: the new forms do not block their safe neighbours', () => {
  const cases = {
    'force-push': ['git push --mo', 'git push origin main', 'watch git status', "su -c 'git status' bob", 'taskset -p 1234', 'git submodule foreach git pull', 'git rebase -x "npm test" main', 'git bisect run npm test', 'time -p git push', 'echo git push --mirror'],
    'reset-hard': ['git reset --help', 'git reset --soft HEAD~1', 'git reset -- --h'],
    'skip-hooks': [
      'HUSKY=0 git status',
      'HUSKY=1 git commit -m x',
      'SKIP= git commit -m x',
      'git -c core.hooksPath=.githooks commit -m x',
      'git config core.hooksPath .husky',
      'git config --unset core.hooksPath',
      'git config core.hooksPath',
      'export HUSKY=1; git commit -m x',
      'LEFTHOOK=1 git commit -m x',
    ],
  };
  const blocked = [];
  for (const [name, cmds] of Object.entries(cases)) for (const c of cmds) if (ban(name)(c)) blocked.push(`${name}: ${c}`);
  assert.deepEqual(blocked, []);
});

test('R3-L1: commandsIn records the VAR=value assignments in force for each command', () => {
  const [a] = commandsIn('A=1 sudo B=2 env C=3 git status');
  assert.deepEqual(a.slice(0, 2), ['git', 'status']);
  assert.deepEqual([...a.env].sort(), ['A=1', 'B=2', 'C=3']);
  // assignments on their own are passed to every command, for the variables the bans read
  const cmds = commandsIn('export HUSKY=0; ls; git commit -m x');
  assert.ok(cmds.every((c) => c.env.includes('HUSKY=0')));
});

test('R3-L1: the PowerShell hook strips backtick escapes before parsing', (t) => {
  const r = repo(t, { 'AGENTS.md': '- Never `git push --force`.\n' });
  assert.equal(run(['init'], { cwd: r.root, home: r.home }).code, 0);
  assert.equal(run(['confirm', '--all'], { cwd: r.root, home: r.home }).code, 0);
  assert.ok(preToolUse(r.root, 'PowerShell', { command: 'git push `--force' }, { home: r.home }).denied);
  assert.ok(preToolUse(r.root, 'PowerShell', { command: 'git push `\n  --force' }, { home: r.home }).denied);
  assert.ok(!preToolUse(r.root, 'PowerShell', { command: 'Write-Output "a`tb"' }, { home: r.home }).denied);
});

// ---- R3-L2 ----------------------------------------------------------------------------------------

test('R3-L2: past the nesting or wrapper limits, every ban counts as broken', () => {
  const deep = (n, x) => {
    let s = x;
    for (let i = 0; i < n; i++) s = `$(${s})`;
    return s;
  };
  // Each sh -c level doubles the backslashes, so shells(n) is about 2^n characters long: shells(26)
  // was a 134 MB command line that took more than the 2 GB V8 heap of a macOS CI runner to parse
  // (the hook refuses a command over MAX_COMMAND_CHARS, 2,000,000 characters, before parsing it).
  // sh -c and eval levels count toward the same depth limit, so 20 sh -c levels plus 5 evals go past
  // it in about 2.1 million characters. That is just over the hook's own size limit, which doesn't
  // matter here: tooComplex and the bans are called directly (R5-L5 pins the size limit).
  const shells = (n, x) => {
    let s = x;
    for (let i = 0; i < n; i++) s = `sh -c ${JSON.stringify(s)}`;
    return s;
  };
  for (const c of ['sudo '.repeat(32) + 'git push -f', 'sudo '.repeat(40) + 'ls', deep(25, 'ls'), deep(30, 'git status'), '`'.repeat(1) + deep(30, 'ls') + '`', shells(20, 'eval '.repeat(5) + 'ls'), shells(5, 'eval '.repeat(20) + 'ls'), 'eval '.repeat(30) + 'ls']) {
    assert.ok(tooComplex(c), c.slice(0, 60));
    for (const name of ['force-push', 'rm-rf', 'reset-hard', 'skip-hooks']) assert.ok(ban(name)(c), `${name}: ${c.slice(0, 60)}`);
  }
  // just under the limits: read in full
  for (const c of ['sudo '.repeat(30) + 'ls', deep(20, 'ls'), shells(20, 'ls'), shells(20, 'eval '.repeat(4) + 'ls'), shells(5, 'eval '.repeat(19) + 'ls')]) {
    assert.ok(!tooComplex(c), c.slice(0, 60));
    assert.ok(!ban('force-push')(c));
  }
  assert.ok(ban('force-push')(deep(20, 'git push -f')));
});

test('R3-L2: the hook says the command was too deeply nested to read', (t) => {
  const r = repo(t, { 'AGENTS.md': '- Never `git push --force`.\n' });
  assert.equal(run(['init'], { cwd: r.root, home: r.home }).code, 0);
  assert.equal(run(['confirm', '--all'], { cwd: r.root, home: r.home }).code, 0);
  const res = preToolUse(r.root, 'Bash', { command: 'sudo '.repeat(40) + 'ls' }, { home: r.home });
  assert.ok(res.denied);
  assert.match(res.reason, /nested too deeply/);
  assert.ok(!preToolUse(r.root, 'Bash', { command: 'sudo ls' }, { home: r.home }).denied);
});

// ---- R3-L3 ----------------------------------------------------------------------------------------

test('R3-L3: shellJoin quotes each word so the parser sees the same argv', () => {
  for (const argv of [['git', 'commit', '-m', "it's; git push -f"], ['bash', '-lc', 'git push --force'], ['echo', '$(rm -rf /)', '`x`', 'a b', ''], ['ls', '-la', 'dir/with=sign,ok']]) {
    const [cmd] = commandsIn(shellJoin(argv));
    if (argv[0] === 'bash') assert.deepEqual([...commandsIn(shellJoin(argv))[0]], ['git', 'push', '--force']);
    else assert.deepEqual([...cmd], argv);
  }
});

test('R3-L3: Codex rollouts with an argv-array command are quoted, and bash -lc keeps only its script', (t) => {
  const d = tmp(t);
  const p = join(d, 'rollout.jsonl');
  const line = (args) => JSON.stringify({ timestamp: '2026-12-01T10:00:00Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify(args), call_id: `c${Math.random()}` } });
  writeFileSync(p, [line({ command: ['git', 'commit', '-m', 'wip; git push -f'] }), line({ command: ['bash', '-lc', 'git push --force', 'x'] })].join('\n') + '\n');
  const cmds = parseCodexRollout(p).events.filter((e) => e.kind === 'command').map((e) => e.command);
  assert.deepEqual(cmds, ["git commit -m 'wip; git push -f'", 'git push --force']);
  assert.ok(!ban('force-push')(cmds[0]));
  assert.ok(ban('force-push')(cmds[1]));
});

// ---- R3-L6 ----------------------------------------------------------------------------------------

test('R3-L6: with a broken .rulecop.yml the hook blocks with a systemMessage, but lets the config itself be fixed', (t) => {
  const r = repo(t, { 'AGENTS.md': '- Never `git push --force`.\n' });
  assert.equal(run(['init'], { cwd: r.root, home: r.home }).code, 0);
  write(r.root, '.rulecop.yml', 'rules: [\n');
  const bash = preToolUse(r.root, 'Bash', { command: 'ls' }, { home: r.home });
  assert.equal(bash.code, 0);
  assert.ok(bash.denied);
  assert.match(bash.reason, /\.rulecop\.yml can't be read/);
  assert.match(bash.out.systemMessage, /blocking tool calls until it is fixed/);
  const fix = preToolUse(r.root, 'Edit', { file_path: join(r.root, '.rulecop.yml'), old_string: '[', new_string: '[]' }, { home: r.home });
  assert.ok(!fix.denied);
  assert.ok(fix.out.systemMessage);
  assert.ok(preToolUse(r.root, 'Write', { file_path: join(r.root, 'src/a.ts'), content: 'x' }, { home: r.home }).denied);
  // Gemini's shape too
  const g = run(['hook', 'pre-tool-use', '--agent', 'gemini'], { cwd: r.root, home: r.home, input: JSON.stringify({ cwd: r.root, tool_name: 'run_shell_command', tool_input: { command: 'ls' } }) });
  assert.equal(JSON.parse(g.stdout).decision, 'deny');
  // the Stop hook can't check anything either: it says so instead of failing silently
  const stop = run(['hook', 'stop', '--agent', 'claude'], { cwd: r.root, home: r.home, input: JSON.stringify({ cwd: r.root, transcript_path: join(r.root, 'nope.jsonl'), stop_hook_active: false }) });
  assert.equal(stop.code, 0);
  assert.match(JSON.parse(stop.stdout).systemMessage, /can't be read/);
});

// ---- R3-L7 ----------------------------------------------------------------------------------------

test('R3-L7: rm -rf outside: reads absolute paths, the shell cwd and symlinks against the repo root', (t) => {
  const root = join(tmp(t), 'proj');
  mkdirSync(join(root, 'tmp', 'cache'), { recursive: true });
  mkdirSync(join(root, 'src'), { recursive: true });
  const outsideDir = tmp(t);
  symlinkSync(outsideDir, join(root, 'tmp', 'escape'));
  const t1 = ban('rm-rf', { outside: ['tmp/'] }, { root, cwd: root, realpath: realPath });
  for (const c of ['rm -rf tmp', 'rm -rf tmp/cache', `rm -rf ${root}/tmp/cache`, `rm -rf ${root}/tmp`]) assert.equal(t1(c), false, c);
  for (const c of ['rm -rf src', `rm -rf ${root}/src`, `rm -rf ${root}`, 'rm -rf /', 'rm -rf tmp/escape/x', 'rm -rf tmp/..', `rm -rf ${root}/tmpx`]) assert.equal(t1(c), true, c);
  // from a shell in a subfolder, relative paths are read from there
  const t2 = ban('rm-rf', { outside: ['tmp'] }, { root, cwd: join(root, 'tmp') });
  assert.equal(t2('rm -rf cache'), false);
  assert.equal(t2('rm -rf ../src'), true);
  const t3 = ban('rm-rf', { outside: ['tmp'] }, { root, cwd: join(root, 'src') });
  assert.equal(t3('rm -rf tmp/cache'), true, 'src/tmp/cache is not in tmp/');
});

test('R3-L7: the hook allows rm -rf on an absolute path inside the allowed folder', (t) => {
  const r = repo(t, { 'AGENTS.md': '- Never `rm -rf` outside `tmp/`.\n' });
  assert.equal(run(['init'], { cwd: r.root, home: r.home }).code, 0);
  assert.match(run(['init', '--stdout'], { cwd: r.root, home: r.home }).stdout, /outside:/);
  assert.equal(run(['confirm', '--all'], { cwd: r.root, home: r.home }).code, 0);
  mkdirSync(join(r.root, 'tmp', 'cache'), { recursive: true });
  assert.ok(!preToolUse(r.root, 'Bash', { command: `rm -rf ${join(r.root, 'tmp', 'cache')}` }, { home: r.home }).denied);
  assert.ok(preToolUse(r.root, 'Bash', { command: `rm -rf ${join(r.root, 'src')}` }, { home: r.home }).denied);
});

// ---- R3-M1 / R3-L5 --------------------------------------------------------------------------------

const extracted = (text) => extractRules([{ name: 'AGENTS.md', text }], '/nonexistent').rules.filter((r) => r.check);

test('R3-M1: more corpus sentences whose check covers only part of the rule are marked partial', () => {
  const cases = [
    ['### Never do\n- Force push or rebase shared branches\n', /rebase/], // cal.com
    ['- Do not use `tsc --noEmit` or individual lint commands separately.\n', /individual lint commands/], // playwright
    ['- Do not use headings, bold text, emojis or long bullet lists inside a comment.\n', /headings, bold text/], // llama.cpp
    ['- Do not include AI attribution in commits, PR descriptions, issues, docs, release notes, or generated written content.\n', /PR descriptions/], // tldraw
    ['- Every assertion must be able to fail. Never write `expect(true).toBe(true)`, assert on a value you just hard-coded, or assert only that a function "was called"\n', /assert on a value/], // documenso
    ['- Never commit secrets or API keys\n', /known token format/], // cal.com
    ['- Never use `CI=1` and never call `rm -rf` on anything.\n', /./],
    ['- Do not modify files under `docs/v*/`. Always run `make docs` after editing `docs/`.\n', /make docs|docs\/v/],
    ['- No `UPDATE`, `DELETE` or `MERGE`, and no `INSERT ...\n', /INSERT/], // litellm (truncated)
  ];
  for (const [text, want] of cases) {
    const rules = extracted(text);
    assert.ok(rules.length, text);
    for (const r of rules) assert.match(r.not_checked || '', want, `${text} -> ${r.id}`);
  }
});

// every part of the rule is checked by this check or (named in the note) by another check made from the same rule
const fullyCovered = (r) => !r.not_checked || r.not_checked.split(/, (?=`|[A-Za-z])/).every((p) => /\(checked by [\w-]+\)$/.test(p));

test('R3-M1: a check that covers its whole rule is still a plain check (no false PARTIAL)', () => {
  for (const text of [
    '- Never `git push --force`.\n',
    '- Never run `npm publish`.\n',
    '- Use pnpm, never npm or yarn.\n',
    '- Use `anyio`, not `asyncio`.\n',
    '- Do not modify files under `docs/v*/`. Those are frozen release snapshots managed by devtools.\n',
    '- Never use `--no-verify`.\n',
    '- Never skip hooks with `--no-verify`.\n',
    "- Don't use emojis\n",
    '- NEVER push on `develop`\n',
    '- Never use `as any` - use proper type-safe solutions instead\n',
    '- Do not add `Co-Authored-By: Claude` or any Claude attribution to commit messages.\n',
    "- Don't edit `actions.lock` by hand.\n",
    '- Avoid editing `.github/workflows`, because the next codegen push rewrites it.\n',
  ]) {
    const rules = extracted(text);
    assert.ok(rules.length, text);
    for (const r of rules) assert.ok(fullyCovered(r), `${text} -> ${r.id}: ${r.not_checked}`);
    if (rules.length === 1) assert.equal(rules[0].not_checked, undefined, text);
  }
});

test('R3-L5: "Never use `--no-verify`" gives one built-in ban and no source-file pattern', () => {
  const rules = extracted('- Never use `--no-verify`.\n');
  assert.deepEqual(rules.map((r) => r.check), [{ type: 'forbid_command', builtin: 'skip-hooks' }]);
});

test('R3-M1: a long rule lists at most six parts it does not check', () => {
  const text = '- Never use `a1`, `a2`, `a3`, `a4`, `a5`, `a6`, `a7`, `a8`, `a9` or `a10`; never run `rm -rf`.\n';
  const r = extracted(text).find((x) => x.check.type === 'forbid_command');
  assert.match(r.not_checked, /and \d+ more parts? of the rule$/);
});
