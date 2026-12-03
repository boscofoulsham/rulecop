// Builder tests for the round-2 review fixes (rulecop.review2.md): built-in bans that parse the
// command (R2-M1), PARTIAL for checks that cover part of a rule (R2-M2), fail-closed hook with a
// time cap (R2-L1), config lookup and paths (R2-L2, R2-L3), bans that contradict their rule (R2-L4).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { repo, run, write, git, transcript, preToolUse, checkJson } from './review/helpers.js';
import { commandsIn } from '../src/shell.js';
import { builtinViolation, BUILTIN_NAMES } from '../src/bans.js';
import { normalizeConfig, ConfigError, loadConfig } from '../src/config.js';
import { preToolDecision } from '../src/hooks.js';
import { timedTest } from '../src/regex-safety.js';
import { extractRules } from '../src/extract.js';

const ban = (name, extra = {}) => (cmd) => builtinViolation([{ name, outside: [], ...extra }], cmd);

// ---- R2-M1: the shell lexer ---------------------------------------------------------------

test('commandsIn: splits a command line into the commands it runs', () => {
  const names = (s) => commandsIn(s).map((a) => a.join(' '));
  assert.deepEqual(names('cd a && sudo -u bob rm -Rf b 2>/dev/null; echo "git push --force"'), ['cd a', 'rm -Rf b', 'echo git push --force']);
  assert.deepEqual(names('git push \\\n  --force origin main'), ['git push --force origin main'], 'line continuation');
  assert.deepEqual(names('bash -c "rm -r -f x"'), ['rm -r -f x'], 'sh -c is parsed');
  assert.deepEqual(names('find . -name x -exec rm -rf {} \\;'), ['find . -name x -exec rm -rf {} ;', 'rm -rf {}']);
  assert.deepEqual(names('FOO=1 env -i BAR=2 nohup /bin/rm -rf x &'), ['/bin/rm -rf x']);
  assert.deepEqual(names('xargs -0 -n 1 rm -rf < list'), ['rm -rf']);
  assert.deepEqual(names('command -v rm'), [], 'command -v only looks rm up');
  assert.deepEqual(names('echo `git rev-parse HEAD` # rm -rf /'), ['git rev-parse HEAD', 'echo $(…)'], 'backticks run, comments do not');
  assert.deepEqual(names("cat > a.sh <<'EOF'\nrm -rf x\nEOF\ngit status"), ['cat', 'git status'], 'heredoc body is data');
  assert.deepEqual(names('bash <<EOF\nrm -rf x\nEOF'), ['rm -rf x', 'bash'], 'heredoc fed to a shell runs');
  assert.deepEqual(names(`git commit -m "$(cat <<'EOF'\nfix: stop using git push --force\nEOF\n)"`), ['cat', 'git commit -m $(…)'], "Claude Code's commit form");
  assert.deepEqual(names('for f in a b; do rm -rf $f; done'), ['for f in a b', 'rm -rf $f']);
  assert.deepEqual(names("r''m -rf x; \\rm -rf y"), ['rm -rf x', 'rm -rf y'], 'quotes and a leading backslash are removed');
});

// ---- R2-M1: the built-in bans -------------------------------------------------------------

test('built-in bans: equivalent spellings match, near misses do not', () => {
  const cases = {
    'force-push': {
      yes: ['git push -f', 'git -C /r push --force', 'git --git-dir .git push -f', 'git push -fu origin x', 'git push origin +main', 'git push origin +refs/heads/a:refs/heads/b', 'bash -c "git push -f"', 'git push -o ci.skip -f', 'git push -o --force'],
      no: ['git push', 'git push --force-with-lease', 'git push --force-if-includes --force-with-lease', 'git push -n origin x', 'echo git push --force', 'git commit -m "git push --force"', 'git pull --force'],
    },
    'rm-rf': {
      yes: ['rm -rf x', 'rm -Rf x', 'rm -r -f x', 'rm --recursive --force x', 'rm --rec --for x', 'rm x -rf', 'sudo -u bob rm -rf x', '/usr/bin/rm -fr x', 'find . -exec rm -rf {} +', 'xargs rm -rf', 'timeout 5 nice -n 3 rm -rf x', 'env -S "rm -rf x"'],
      no: ['rm -r x', 'rm -f x', 'rm -- -rf', 'echo rm -rf x', 'git rm -rf x', 'trash -rf x', 'command -v rm'],
    },
    'reset-hard': {
      yes: ['git reset --hard', 'git -C r reset --hard HEAD~1', 'git reset --ha', 'git --no-pager reset origin/main --hard'],
      no: ['git reset --soft HEAD~1', 'git reset', 'git checkout --hard'],
    },
    'skip-hooks': {
      yes: ['git commit --no-verify', 'git commit -n -m x', 'git commit -nm x', 'git commit -anm x', 'git push --no-verify', 'git merge --no-verify x', 'git commit --no-veri -m x', 'git -c core.hooksPath=/dev/null commit -m x', 'git -C r commit --no-verify'],
      no: ['git commit -m x', 'git commit -mn', 'git commit -am "fix"', 'git push -n', 'git commit -m "--no-verify is bad"', 'git log --grep=--no-verify', 'git -c core.hooksPath=.githooks commit -m x'],
    },
  };
  assert.deepEqual(Object.keys(cases).sort(), [...BUILTIN_NAMES].sort());
  for (const [name, { yes, no }] of Object.entries(cases)) {
    const t = ban(name);
    assert.deepEqual(yes.filter((c) => !t(c)), [], `${name}: missed`);
    assert.deepEqual(no.filter((c) => t(c)), [], `${name}: false positives`);
  }
});

test('built-in rm-rf with outside: allowed only when every target is under the folder', () => {
  const t = ban('rm-rf', { outside: ['tmp/'] });
  // the folder itself counts as inside it (R3-L7); an absolute path needs the repo root, which the hook passes
  for (const c of ['rm -rf tmp/a', 'rm -rf ./tmp/a tmp/b', 'rm -r -f "tmp/x y"', 'rm -rf tmp']) assert.equal(t(c), false, c);
  for (const c of ['rm -rf build', 'rm -rf tmp/a build', 'rm -rf tmp/../src', 'rm -rf /abs/tmp/x', 'rm -rf tmpfoo', 'rm -rf $DIR', 'find tmp | xargs rm -rf']) assert.equal(t(c), true, c);
});

test('built-in bans: a padded or huge command is parsed in linear time', () => {
  const t0 = Date.now();
  assert.equal(ban('skip-hooks')('git push '.repeat(20000) + '--no-verify'), true);
  assert.equal(ban('force-push')(`cat > big.ts <<'EOF'\n${'export const x = 1;\n'.repeat(50000)}EOF\ngit push --force`), true);
  assert.equal(ban('force-push')('$('.repeat(5000) + 'git push -f' + ')'.repeat(5000)), true, 'nesting past the depth limit fails closed (R3-L2)');
  assert.ok(Date.now() - t0 < 5000, `${Date.now() - t0} ms`);
});

test('config: builtin bans are validated, and a check can have a builtin and a pattern', () => {
  assert.throws(() => normalizeConfig({ rules: [{ id: 'x', check: { type: 'forbid_command', builtin: 'nope' } }] }), /builtin must be one or more of force-push/);
  assert.throws(() => normalizeConfig({ rules: [{ id: 'x', check: { type: 'forbid_command', builtin: 'force-push', outside: 'tmp/' } }] }), /only applies to builtin rm-rf/);
  assert.throws(() => normalizeConfig({ rules: [{ id: 'x', check: { type: 'forbid_command' } }] }), ConfigError);
  const c = normalizeConfig({ rules: [{ id: 'x', confirmed: true, check: { type: 'forbid_command', builtin: ['force-push', 'rm-rf'], pattern: '\\bnpm\\s+publish\\b' } }] });
  for (const cmd of ['git push -f', 'rm -rf x', 'npm publish']) assert.ok(preToolDecision(c, { tool_name: 'Bash', tool_input: { command: cmd } }, '/nonexistent'), cmd);
  assert.equal(preToolDecision(c, { tool_name: 'Bash', tool_input: { command: 'git push' } }, '/nonexistent'), null);
});

test('check uses the same parsing as the hook: rm -r -f and git -C ... push -fu in a session fail', (t) => {
  const r = repo(t, { 'CLAUDE.md': '- Never `git push --force`.\n- Never run `rm -rf`.\n' });
  assert.equal(run(['init'], { cwd: r.root, home: r.home }).code, 0);
  const tp = transcript(join(r.base, 's.jsonl'), r.root, [{ bash: `git -C ${r.root} push -fu origin main` }, { bash: 'rm -r -f build' }, { bash: 'echo "never rm -rf"' }]);
  const c = checkJson(r.root, r.home, ['--transcript', tp]);
  assert.equal(c.status['no-force-push'], 'fail');
  assert.equal(c.status['no-rm-rf'], 'fail');
  const rm = c.report.results.find((x) => x.id === 'no-rm-rf');
  assert.equal(rm.evidence.length, 1, 'the echo is not a rm -rf');
});

test('confirm lists what a built-in ban blocks in words, and regexes without the long command-start prefix', (t) => {
  const r = repo(t, { 'CLAUDE.md': '- Never `git push --force`.\n- Never run `npm publish`.\n' });
  run(['init'], { cwd: r.root, home: r.home });
  const list = run(['confirm'], { cwd: r.root, home: r.home }).stdout;
  assert.match(list, /hooks: blocks git push with --force or -f \(also combined, like -fu\), --mirror or a \+refspec[^\n]*--force-with-lease is allowed/);
  assert.doesNotMatch(list, /sudo\|npx\|bunx/, 'the command-start prefix is shown as a placeholder');
});

// ---- R2-M2: partial checks ------------------------------------------------------------------

test('a check that covers part of its rule: init marks it, check and report say PARTIAL with what is not checked', (t) => {
  const r = repo(t, { 'AGENTS.md': '- AVOID using `panic!`, `unreachable!`, `.unwrap()`, unsafe code, and clippy rule ignores\n- Never `git push --force`.\n', 'src/lib.rs': 'fn main() {}\n' });
  const i = run(['init'], { cwd: r.root, home: r.home });
  assert.match(i.stdout, /no-panic-unreachable-unwrap\s+AGENTS\.md:1\s+\(warn\)\s+\(partial\)/);
  assert.match(i.stdout, /1 check covers only part of its rule[\s\S]*no-panic-unreachable-unwrap: not checked: unsafe code, clippy rule ignores/);
  const tp = transcript(join(r.base, 's.jsonl'), r.root, [{ bash: 'cargo test' }]);
  const text = run(['check', '--transcript', tp], { cwd: r.root, home: r.home });
  assert.equal(text.code, 0);
  assert.match(text.stdout, /PARTIAL +no-panic-unreachable-unwrap[^\n]*\n +not checked: unsafe code, clippy rule ignores/);
  assert.match(text.stdout, /PASS {5}no-force-push/, 'a check that covers its whole rule is still PASS');
  assert.match(text.stdout, /1 passed, 1 partly checked/);
  const json = checkJson(r.root, r.home, ['--transcript', tp]);
  const p = json.report.results.find((x) => x.id === 'no-panic-unreachable-unwrap');
  assert.equal(p.status, 'partial');
  assert.equal(p.not_checked, 'unsafe code, clippy rule ignores');
  assert.equal(json.report.summary.partial, 1);
  const md = run(['report', '--md', '--transcript', tp], { cwd: r.root, home: r.home }).stdout;
  assert.match(md, /🟡 \| AVOID using[^\n]*\*\*partly checked\*\*, not checked: unsafe code, clippy rule ignores/);
  assert.match(md, /all 2 checked rules followed \(1 only partly checked\)/);
  // a hand-edited config: delete not_checked and it is a plain PASS again
  const cfg = loadConfig(r.root);
  assert.equal(cfg.rules.find((x) => x.id === 'no-panic-unreachable-unwrap').notChecked, 'unsafe code, clippy rule ignores');
});

test('partial: one rule split into two checks names the sibling that checks the rest', () => {
  const rules = extractRules([{ name: 'A.md', text: '- Never `git push --force` and never edit `src/gen/`.\n' }], '/nonexistent').rules;
  const byType = Object.fromEntries(rules.map((x) => [x.check.type, x]));
  assert.match(byType.protect_path.not_checked || '', /`git push --force` \(checked by no-force-push\)/);
  assert.match(byType.forbid_command.not_checked || '', /`src\/gen\/` \(checked by protect-src-gen\)/);
  // a ban the extractor didn't turn into a check is listed plainly
  const one = extractRules([{ name: 'A.md', text: '- Never edit `src/gen/` and never run `npm publish`.\n' }], '/nonexistent').rules;
  assert.deepEqual(one.map((x) => [x.id, x.not_checked]), [['protect-src-gen', '`npm publish`']]);
});

// ---- R2-L1: fail closed, with a time cap -------------------------------------------------------

test('timedTest with a deadline keeps retrying a starved run but never runs past the deadline', () => {
  let clock = 0;
  const now = () => clock;
  const starved = (prev) => (prev ? { user: 0, system: 0 } : { user: 0, system: 0 });
  // every attempt "times out" without using the CPU; the fake clock moves 100 ms per attempt
  const slow = /^(a+)+$/;
  let attempts = 0;
  const cpu = (prev) => {
    if (!prev) {
      attempts += 1;
      clock += 100;
    }
    return starved(prev);
  };
  assert.equal(timedTest(slow, 'a'.repeat(40) + '!', 20, { cpuUsage: cpu, deadline: 1000, now }), null);
  assert.ok(attempts > 3, `retried past 3 attempts while starved (${attempts})`);
  assert.ok(clock <= 1100, 'stopped at the deadline');
});

test('PreToolUse: many slow confirmed rules are capped by the time budget and the call is denied', () => {
  const rules = Array.from({ length: 20 }, (_, i) => ({ id: `slow-${i}`, rule: 'x', confirmed: true, check: { type: 'forbid_command', pattern: '^(a+)+$' } }));
  const cfg = normalizeConfig({ rules });
  const t0 = Date.now();
  const reason = preToolDecision(cfg, { tool_name: 'Bash', tool_input: { command: 'a'.repeat(40) + '!' } }, '/nonexistent', { deadline: Date.now() + 800 });
  assert.ok(Date.now() - t0 < 3000, `${Date.now() - t0} ms`);
  assert.match(reason, /couldn't finish checking it[\s\S]*slow-0/);
});

// ---- R2-L2 / R2-L3: which config, which path ------------------------------------------------------

const PROTECT = '- Never edit `prisma/migrations/`; it is generated.\n';

function confirmed(t) {
  const r = repo(t, { 'CLAUDE.md': PROTECT, 'prisma/migrations/001.sql': 'a\n' });
  run(['init'], { cwd: r.root, home: r.home });
  run(['confirm', '--all'], { cwd: r.root, home: r.home });
  return r;
}

test('PreToolUse: in a nested repo without CLAUDE_PROJECT_DIR (Codex), the outer project config is found by walking up', (t) => {
  const r = confirmed(t);
  const nested = join(r.root, 'vendor', 'lib');
  mkdirSync(nested, { recursive: true });
  git(nested, 'init', '-q', '-b', 'main');
  const input = JSON.stringify({ cwd: nested, tool_name: 'apply_patch', tool_input: { command: `*** Begin Patch\n*** Update File: ${join(r.root, 'prisma/migrations/001.sql')}\n@@\n-a\n+b\n*** End Patch\n` } });
  const res = run(['hook', 'pre-tool-use', '--agent', 'codex'], { cwd: nested, input, home: r.home, env: { CLAUDE_PROJECT_DIR: '', GEMINI_PROJECT_DIR: '' } });
  assert.match(res.stdout, /"deny"/, res.stderr);
});

test('PreToolUse: a link inside the repo into a protected folder, and a case-only variant, are denied', (t) => {
  const r = confirmed(t);
  symlinkSync(join(r.root, 'prisma', 'migrations'), join(r.root, 'm'));
  const viaLink = preToolUse(r.root, 'Edit', { file_path: join(r.root, 'm/001.sql'), old_string: 'a', new_string: 'b' }, { home: r.home });
  assert.equal(viaLink.denied, true);
  assert.match(viaLink.reason, /m\/001\.sql -> prisma\/migrations\/001\.sql/);
  assert.equal(preToolUse(r.root, 'Write', { file_path: join(r.root, 'm/new.sql'), content: 'x' }, { home: r.home }).denied, true, 'a new file through the link');
  assert.equal(preToolUse(r.root, 'Edit', { file_path: join(r.root, 'Prisma/Migrations/001.sql'), old_string: 'a', new_string: 'b' }, { home: r.home }).denied, true);
  assert.equal(preToolUse(r.root, 'Edit', { file_path: join(r.root, 'prisma/schema.prisma'), old_string: 'a', new_string: 'b' }, { home: r.home }).denied, false);
});

// ---- R2-L4: bans that contradict their own rule ---------------------------------------------------

test('init: no bans from naming rules, conditional or qualified PR rules, or a description of amending', () => {
  const ids = (text) => extractRules([{ name: 'A.md', text }], '/nonexistent').rules.filter((x) => x.check && x.check.type === 'forbid_command').map((x) => x.id);
  assert.deepEqual(ids("- Name constructors `new` or `from_*`. Don't use names such as `find`, `get` or `lookup`.\n"), [], 'biome');
  assert.deepEqual(ids('- For ghstack commits, amending the message is a no-op, so just remind the user.\n'), [], 'pytorch');
  assert.deepEqual(ids('- If the requested work is a duplicate or trivial busywork, do not open a PR.\n'), [], 'ray');
  assert.deepEqual(ids("- Do not create a new PR/branch off the existing PR to fix/add something that could've been committed to it.\n"), [], 'litellm');
  assert.deepEqual(ids('- Never amend commits.\n'), ['no-amend']);
  assert.deepEqual(ids('- Never open pull requests.\n'), ['no-gh-pr-create']);
});

test('init: "never open a PR against `main`" blocks PRs into main only', (t) => {
  const r = repo(t, { 'AGENTS.md': '- Target the one matching the work; never open a PR against `main`.\n' });
  run(['init'], { cwd: r.root, home: r.home });
  run(['confirm', '--all'], { cwd: r.root, home: r.home });
  const deny = (command) => preToolUse(r.root, 'Bash', { command }, { home: r.home }).denied;
  assert.equal(deny('gh pr create --base main --fill'), true);
  assert.equal(deny('gh pr create --fill'), true, 'no --base: the default branch, which may be main');
  assert.equal(deny('gh pr create --base dev --fill'), false);
  assert.equal(deny('gh pr create -B maintenance --fill'), false);
});

test('a hand-written rule using builtin in .rulecop.yml works end to end', (t) => {
  const r = repo(t, {});
  write(r.root, '.rulecop.yml', 'version: 1\nrules:\n  - id: no-wipe\n    rule: Never delete anything outside tmp/.\n    confirmed: true\n    check:\n      type: forbid_command\n      builtin: rm-rf\n      outside: tmp/\n');
  assert.equal(preToolUse(r.root, 'Bash', { command: 'rm -rf tmp/cache' }, { home: r.home }).denied, false);
  assert.equal(preToolUse(r.root, 'Bash', { command: 'cd x && rm -R -f ../src' }, { home: r.home }).denied, true);
  writeFileSync(join(r.root, 'x'), '');
});
