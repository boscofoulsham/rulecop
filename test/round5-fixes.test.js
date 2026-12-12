// Tests for the round-5 review fixes (rulecop.review5.md): R5-L1 `outside:` targets that reach out
// through a dot glob or a cd that runs before an rm written earlier, R5-L2 a core.hooksPath other
// than the repo's hooks folder, R5-L3 two su spellings, R5-L4 trap actions, R5-L5 huge commands.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { builtinViolation } from '../src/bans.js';
import { commandsIn } from '../src/shell.js';
import { normalizeConfig } from '../src/config.js';
import { preToolDecision, realPath, realPathCached, MAX_COMMAND_CHARS } from '../src/hooks.js';
import { commandMatches } from '../src/checks.js';
import { gitHooksFolder } from '../src/git.js';
import { repo, run, preToolUse, tmp, git, BIN } from './review/helpers.js';

const ban = (name, outside = []) => [{ name, outside }];
const q1 = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
const CONTEXTS = [(c) => c, (c) => `${c}; echo done`, (c) => `bash -c ${q1(c)}`, (c) => `$(${c})`, (c) => `if true; then ${c}; fi`];

function folders(t) {
  const root = join(tmp(t), 'r');
  for (const d of ['tmp/cache', 'src', '.git/hooks', '.husky']) mkdirSync(join(root, d), { recursive: true });
  return { root, ctx: { root, cwd: root, exists: existsSync } };
}

function confirmedRepo(t, text) {
  const r = repo(t, { 'AGENTS.md': text });
  assert.equal(run(['init'], { cwd: r.root, home: r.home }).code, 0);
  assert.equal(run(['confirm', '--all'], { cwd: r.root, home: r.home }).code, 0);
  return r;
}
const hookEnv = (r) => ({ home: r.home, env: { CLAUDE_PROJECT_DIR: r.root } });

// ---- R5-L1 ----------------------------------------------------------------------------------------

test('R5-L1: a glob that can match . or .. counts as outside; other globs in tmp/ are fine', (t) => {
  const { ctx } = folders(t);
  const out = (c) => builtinViolation(ban('rm-rf', ['tmp/']), c, ctx);
  const lib = (c) => builtinViolation(ban('rm-rf', ['tmp/']), c);
  const blocked = ['rm -rf tmp/.?/src', 'rm -rf tmp/.*/src', 'rm -rf tmp/..*/src', 'rm -rf tmp/.[.]/src', 'rm -rf tmp/.[!a]/src', 'rm -rf tmp/.?', 'rm -rf "tmp/".?/src', 'rm -rf tmp/@(..)/src', 'rm -rf tmp/x/+(..)/../src'];
  const allowed = ['rm -rf tmp/*', 'rm -rf tmp/*/cache', 'rm -rf tmp/.cache*', 'rm -rf tmp/.[a-z]*', 'rm -rf tmp/x?', 'rm -rf tmp/[.]x', 'rm -rf tmp/.[]]x', 'rm -rf tmp/**/node_modules'];
  const wrong = [];
  for (const c of blocked) for (const cx of CONTEXTS) if (!out(cx(c)) || !lib(cx(c))) wrong.push(`allowed: ${cx(c)}`);
  for (const c of allowed) for (const cx of CONTEXTS) if (out(cx(c)) || lib(cx(c))) wrong.push(`blocked: ${cx(c)}`);
  assert.deepEqual(wrong, []);
});

test('R5-L1: with a loop, a function or a trap in the line, a cd anywhere makes every relative target unreadable', (t) => {
  const { ctx } = folders(t);
  const out = (c) => builtinViolation(ban('rm-rf', ['tmp/']), c, ctx);
  const blocked = [
    'for i in 1 2; do rm -rf tmp; cd /; done',
    'while true; do rm -rf tmp; cd ..; done',
    'until false; do rm -rf tmp/x; popd; done',
    'select x in a; do rm -rf tmp; cd /; done',
    'f() { rm -rf tmp; }; cd /; f',
    'f () { rm -rf tmp; }; cd /; f',
    'function f { rm -rf tmp; }; cd /; f',
    'trap "rm -rf tmp" EXIT; cd /',
    "trap -- 'rm -rf tmp/x' EXIT; pushd /",
    'chdir /; rm -rf tmp',
    'chdir / && rm -rf tmp/cache',
  ];
  // no cd anywhere, or no loop/function/trap: as before
  const allowed = ['for i in 1 2; do rm -rf tmp/cache; done', 'f() { rm -rf tmp; }; f', "trap 'rm -rf tmp' EXIT", 'rm -rf tmp; cd /', 'while read f; do rm -rf "tmp/x"; done < list'];
  const wrong = [];
  for (const c of blocked) for (const cx of CONTEXTS) if (!out(cx(c))) wrong.push(`allowed: ${cx(c)}`);
  for (const c of allowed) for (const cx of CONTEXTS) if (out(cx(c))) wrong.push(`blocked: ${cx(c)}`);
  assert.deepEqual(wrong, []);
  // the mark is on the commands, so check and the hook both see it
  assert.ok(commandsIn('f() { rm -rf tmp; }; cd /; f').every((c) => c.cwdMoved));
  assert.ok(!commandsIn('f() { rm -rf tmp; }; f').some((c) => c.cwdMoved));
});

test('R5-L1: `!(cmd)` is still a negated subshell whose commands are read; `x@(…)` is one word', () => {
  assert.ok(builtinViolation(ban('force-push'), '!(git push -f)'));
  assert.ok(builtinViolation(ban('force-push'), 'if !(git push -f); then echo; fi'));
  assert.deepEqual([...commandsIn('ls tmp/@(a|b)/x')[0]], ['ls', 'tmp/@(a|b)/x']);
});

// ---- R5-L2 ----------------------------------------------------------------------------------------

test('R5-L2: with the repo\'s hooks folder known, any other core.hooksPath turns hooks off, read from the top of the work tree', (t) => {
  const { root, ctx } = folders(t);
  const known = { ...ctx, hooksFolder: () => ({ top: root, hooks: join(root, '.git/hooks') }) };
  const off = (c, x = known) => builtinViolation(ban('skip-hooks'), c, x);
  for (const p of ['.', './', 'src', '.git', '.husky', 'src/../src', '.githooks', 'tmp/cache']) {
    assert.ok(off(`git -c core.hooksPath=${p} commit -m x`), p);
    assert.ok(off(`git config core.hooksPath ${p}`), p);
    assert.ok(off(`GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=${p} git commit -m x`), p);
  }
  for (const p of ['.git/hooks', './.git/hooks', '.git/hooks/', 'src/../.git/hooks']) assert.ok(!off(`git -c core.hooksPath=${p} commit -m x`), p);
  // from a shell in tmp/, `.git/hooks` is still <root>/.git/hooks, and `cache` is <root>/cache
  const inTmp = { ...known, cwd: join(root, 'tmp') };
  assert.ok(!off('git -c core.hooksPath=.git/hooks commit -m x', inTmp));
  assert.ok(off('git -c core.hooksPath=cache commit -m x', inTmp));
  // a symlink to the hooks folder is the hooks folder
  symlinkSync(join(root, '.git/hooks'), join(root, 'hooklink'));
  assert.ok(!off('git -c core.hooksPath=hooklink commit -m x', { ...known, realpath: realPath }));
  assert.ok(off('git -c core.hooksPath=hooklink commit -m x'));
});

test('R5-L2: when the hooks folder is not known, only the usual hook folders count as on (and, in the hook, only if they exist under the root)', (t) => {
  const { root, ctx } = folders(t);
  const off = (c, x = ctx) => builtinViolation(ban('skip-hooks'), c, x);
  for (const p of ['.git/hooks', '.husky', './.husky/']) assert.ok(!off(`git -c core.hooksPath=${p} commit -m x`), p);
  assert.ok(off('git -c core.hooksPath=.githooks commit -m x'), '.githooks does not exist here');
  assert.ok(off('git -c core.hooksPath=.husky commit -m x', { ...ctx, cwd: join(root, 'tmp') }) === false, 'read from the root, not the shell folder');
  for (const p of ['.', 'src', '.git', 'tmp/cache']) assert.ok(off(`git -c core.hooksPath=${p} commit -m x`), p);
  // git -C <other repo> or after a cd, with no way to ask git about that repo (no hooksFolderAt):
  // the usual names aren't trusted without a look, so they count as off (R6-L2, fails closed)
  const k = { ...ctx, hooksFolder: () => ({ top: root, hooks: join(root, '.git/hooks') }) };
  assert.ok(off('git -C ../other -c core.hooksPath=.husky commit -m x', k));
  assert.ok(off('cd ../other && git -c core.hooksPath=.githooks commit -m x', k));
  assert.ok(off('git -C ../other -c core.hooksPath=src commit -m x', k));
});

test('R5-L2: gitHooksFolder reads the configured core.hooksPath, from any folder in the repo', (t) => {
  const r = repo(t, {});
  mkdirSync(join(r.root, 'src'), { recursive: true });
  const a = gitHooksFolder(r.root);
  assert.ok(a && a.hooks.replace(/\\/g, '/').endsWith('/.git/hooks'), JSON.stringify(a));
  git(r.root, 'config', 'core.hooksPath', '.husky/_');
  const b = gitHooksFolder(join(r.root, 'src'));
  assert.ok(b.hooks.replace(/\\/g, '/').endsWith('/.husky/_'), JSON.stringify(b));
  assert.equal(gitHooksFolder(tmp(t)), null);
});

test('R5-L2: in the hook and in check, git -c core.hooksPath=src (an existing folder) skips hooks', (t) => {
  const r = confirmedRepo(t, '- Never skip hooks with `--no-verify`.\n');
  mkdirSync(join(r.root, 'src'));
  const deny = (cmd) => preToolUse(r.root, 'Bash', { command: cmd }, hookEnv(r)).denied;
  assert.ok(deny('git -c core.hooksPath=src commit -m x'));
  assert.ok(deny('git -c core.hooksPath=. commit -m x'));
  assert.ok(!deny('git -c core.hooksPath=.git/hooks commit -m x'));
  // check: commandMatches with the repo's folder
  const check = { type: 'forbid_command', bans: [{ name: 'skip-hooks', outside: [] }] };
  const hooksFolder = () => gitHooksFolder(r.root);
  assert.ok(commandMatches(check, 'git -c core.hooksPath=src commit -m x', { root: r.root, cwd: r.root, hooksFolder }));
  assert.ok(!commandMatches(check, 'git -c core.hooksPath=.git/hooks commit -m x', { root: r.root, cwd: r.root, hooksFolder }));
});

// ---- R5-L3 ----------------------------------------------------------------------------------------

test('R5-L3: su and runuser read -c with the script attached, and -c after -- (the user\'s shell)', () => {
  const fp = (c) => builtinViolation(ban('force-push'), c);
  const P = 'git push -f';
  const caught = [`su -c${q1(P)} root`, `su -lc${q1(P)} root`, `su root -- -c ${q1(P)}`, `su -- root -c ${q1(P)}`, `su root -- -l -c ${q1(P)}`, `su - root -- -lc ${q1(P)}`, `runuser bob -- -c ${q1(P)}`, `runuser -c${q1(P)} bob`, `script -q -c${q1(P)} /dev/null`];
  for (const c of caught) for (const cx of CONTEXTS) assert.ok(fp(cx(c)), cx(c));
  const fine = [`su -c${q1('git status')} root`, `su root -- -c ${q1('git push')}`, 'su root -- -x', 'su -s /bin/sh -c "git status" root', 'runuser -u bob -- git push', 'runuser -u bob -- git -c x=y status'];
  for (const c of fine) for (const cx of CONTEXTS) assert.ok(!fp(cx(c)), cx(c));
  // runuser -u still runs its command (not a shell)
  assert.ok(fp('runuser -u bob -- git push -f'));
  assert.ok(builtinViolation(ban('skip-hooks'), 'runuser -u bob -- git -c core.hooksPath=/dev/null commit -m x'));
});

// ---- R5-L4 ----------------------------------------------------------------------------------------

test('R5-L4: trap actions are read like eval strings', () => {
  const hit = (name, c) => builtinViolation(ban(name), c);
  for (const c of ["trap 'git push -f' EXIT", 'trap "git push --force" INT TERM', "trap -- 'git push -f' EXIT", "trap 'cleanup; git push -f origin main' 0"]) {
    for (const cx of CONTEXTS) assert.ok(hit('force-push', cx(c)), cx(c));
  }
  assert.ok(hit('reset-hard', 'trap -- "git reset --hard" EXIT'));
  assert.ok(hit('skip-hooks', "trap 'git commit --no-verify -m x' EXIT"));
  for (const c of ['trap -p EXIT', 'trap -l', 'trap - EXIT', "trap '' INT", "trap 'echo git push -f' EXIT", 'echo trap git push -f']) assert.ok(!hit('force-push', c), c);
});

// ---- R5-L5 ----------------------------------------------------------------------------------------

test('R5-L5: realPathCached gives the same answers as realPath, symlinks and missing tails included', (t) => {
  const root = join(tmp(t), 'p');
  mkdirSync(join(root, 'tmp', 'a'), { recursive: true });
  const outside = tmp(t);
  symlinkSync(outside, join(root, 'tmp', 'link'));
  symlinkSync(join(root, 'tmp', 'link'), join(root, 'tmp', 'link2'));
  symlinkSync(join(root, 'nowhere'), join(root, 'tmp', 'dangling'));
  const cached = realPathCached();
  for (const p of ['tmp', 'tmp/a', 'tmp/a/missing/deeper', 'tmp/link', 'tmp/link/x', 'tmp/link2/x/y', 'tmp/dangling', 'tmp/dangling/x', 'missing', '.']) {
    assert.equal(cached(join(root, p)), realPath(join(root, p)), p);
    assert.equal(cached(join(root, p)), realPath(join(root, p)), `${p} (cached)`);
  }
});

test('R5-L5: a huge rm is read once per distinct target, and a symlink out of tmp/ is still caught', (t) => {
  const root = join(tmp(t), 'p');
  mkdirSync(join(root, 'tmp'), { recursive: true });
  symlinkSync(tmp(t), join(root, 'tmp', 'escape'));
  const ctx = { root, cwd: root, realpath: realPathCached(), exists: existsSync };
  const many = Array.from({ length: 20000 }, (_, i) => `tmp/a${i % 5000}`).join(' ');
  const t0 = Date.now();
  assert.equal(builtinViolation(ban('rm-rf', ['tmp/']), `rm -rf ${many}`, ctx), false);
  assert.equal(builtinViolation(ban('rm-rf', ['tmp/']), `rm -rf ${many} tmp/escape/x`, ctx), true);
  assert.equal(builtinViolation(ban('rm-rf', ['tmp/']), `rm -rf tmp/escape/x ${many}`, ctx), true);
  assert.equal(builtinViolation(ban('rm-rf', ['tmp/']), `rm -rf ${many} /etc`, ctx), true);
  assert.ok(Date.now() - t0 < 5000, `${Date.now() - t0} ms`);
});

test('R5-L5: a command over the size limit is denied with a short note, without being read', (t) => {
  const r = confirmedRepo(t, '- Never `rm -rf` outside `tmp/`.\n');
  const cmd = 'rm -rf ' + 'tmp/a '.repeat(Math.ceil((MAX_COMMAND_CHARS + 10) / 6)) + 'tmp/b';
  const t0 = Date.now();
  const d = preToolUse(r.root, 'Bash', { command: cmd }, hookEnv(r));
  assert.ok(Date.now() - t0 < 10000, `${Date.now() - t0} ms`);
  assert.ok(d.denied);
  assert.match(d.reason, /too long for it to check/);
  assert.match(d.out.systemMessage, /rulecop: blocked a command because the command is too long/);
  // without any confirmed command rule, a long command isn't the hook's business
  const r2 = confirmedRepo(t, '- Never edit `migrations/`.\n');
  assert.ok(!preToolUse(r2.root, 'Bash', { command: cmd }, hookEnv(r2)).denied);
});

test('R5-L5: the size limit is exactly 2,000,000 characters of the command (JavaScript string length)', () => {
  assert.equal(MAX_COMMAND_CHARS, 2_000_000);
  const cfg = normalizeConfig({ rules: [{ id: 'no-force', rule: 'x', confirmed: true, check: { type: 'forbid_command', builtin: 'force-push' } }] });
  const decide = (command) => {
    let note = null;
    const reason = preToolDecision(cfg, { tool_name: 'Bash', tool_input: { command }, cwd: '/nonexistent' }, '/nonexistent', { onLimit: (w) => (note = w) });
    return { reason, note };
  };
  const sized = (head, n, fill = 'a') => head + fill.repeat(n - head.length);
  // exactly at the limit: read in full, so the force push is found (not refused for its length)
  const at = decide(sized('git push --force origin ', 2_000_000));
  assert.equal(at.note, null);
  assert.match(at.reason, /it breaks a project rule\.\n- no-force:/);
  assert.equal(decide(sized('ls ', 2_000_000)).reason, null);
  // one over: refused without being read
  const over = decide(sized('git push --force origin ', 2_000_001));
  assert.equal(over.note, 'the command is too long for it to check (2,000,001 characters; the limit is 2,000,000)');
  assert.match(over.reason, /too long for it to check/);
  assert.doesNotMatch(over.reason, /no-force/);
  // characters are UTF-16 code units: an emoji counts as 2
  const emoji = 'ls ' + '\u{1F600}'.repeat(999_998);
  assert.equal(decide(emoji + 'a').note, null);
  assert.match(decide(emoji + 'ab').note, /2,000,001 characters/);
});

test('R5-L5: the limit counts characters of the command, not bytes of the hook input', (t) => {
  const r = confirmedRepo(t, '- Never `git push --force`.\n');
  // 2,000,000 characters, about 4 MB of JSON on stdin: still read, and denied for the force push
  const head = 'git push --force origin ';
  const d = preToolUse(r.root, 'Bash', { command: head + '\u00e9'.repeat(2_000_000 - head.length) }, hookEnv(r));
  assert.ok(d.denied, d.stdout + d.stderr);
  assert.match(d.reason, /it breaks a project rule/);
  assert.doesNotMatch(d.reason, /too long/);
});

test('R5-L5: command checks that run past the time limit deny the call (they never let it through)', () => {
  const cfg = normalizeConfig({ rules: [{ id: 'no-wipe', rule: 'x', confirmed: true, check: { type: 'forbid_command', builtin: 'rm-rf', outside: 'tmp/' } }] });
  const cmd = 'rm -rf ' + Array.from({ length: 60000 }, (_, i) => `tmp/a${i}`).join(' ');
  // Reading the call takes well under 1 ms here and the command checks about a second, but on a
  // loaded machine (a CI runner) reading alone can pass a 5 ms limit, and the note then says
  // "checking the tool call". So the limit doubles until it falls inside the command checks; every
  // limit hit on the way must deny too.
  const notes = [];
  let hitCommand = false;
  for (let limitMs = 5; limitMs <= 60000 && !hitCommand; limitMs *= 2) {
    let note = null;
    const reason = preToolDecision(cfg, { tool_name: 'Bash', tool_input: { command: cmd }, cwd: '/nonexistent' }, '/nonexistent', { limitMs, onLimit: (w) => (note = w) });
    assert.ok(note, `limit ${limitMs} ms: the checks finished inside it, so the command checks were never past the limit (${JSON.stringify(notes)})`);
    assert.match(reason, /rulecop blocked this because checking the (?:command|tool call) took more than \d+ seconds?/);
    assert.match(reason, /Split it into smaller commands/);
    notes.push(note);
    hitCommand = /checking the command took more than/.test(note);
  }
  assert.ok(hitCommand, JSON.stringify(notes));
  // the same command with the normal limit is read and allowed
  assert.equal(preToolDecision(cfg, { tool_name: 'Bash', tool_input: { command: cmd }, cwd: '/nonexistent' }, '/nonexistent'), null);
});

test('R5-L5: the hook decides a 1.2 MB rm and lines with many assignments in a few seconds', (t) => {
  const r = confirmedRepo(t, '- Never `rm -rf` outside `tmp/`.\n- Never skip hooks with `--no-verify`.\n');
  const time = (cmd) => {
    const t0 = Date.now();
    const p = spawnSync(process.execPath, [BIN, 'hook', 'pre-tool-use', '--agent', 'claude'], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: cmd }, cwd: r.root }), encoding: 'utf8', cwd: r.root, env: { ...process.env, HOME: r.home, CLAUDE_PROJECT_DIR: r.root }, maxBuffer: 1e8 });
    return { ms: Date.now() - t0, denied: JSON.parse(p.stdout).hookSpecificOutput?.permissionDecision === 'deny' };
  };
  const a = time('rm -rf ' + 'tmp/a '.repeat(200000) + '/etc');
  assert.ok(a.denied && a.ms < 8000, JSON.stringify(a));
  // was quadratic: every lone assignment copied onto every command
  const b = time('X=1;git commit -m a;'.repeat(50000) + 'HUSKY=0 git commit -m b');
  assert.ok(b.denied && b.ms < 8000, JSON.stringify(b));
});
