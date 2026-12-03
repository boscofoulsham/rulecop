// Review round 2 (Gate 2): is `init` honest about what it can and can't check, and do the round-1
// false positives stay fixed on the real corpus sentences? Rule texts are short excerpts from the public
// instruction files in corpus/manifest.json. Tests named after a finding reproduced it in rulecop.review2.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { extractRules } from '../../src/extract.js';
import { normalizeConfig } from '../../src/config.js';
import { repo, run, preToolUse, ROOT } from './helpers.js';

function rulesFor(text) {
  return extractRules([{ name: 'AGENTS.md', text }], '/nonexistent').rules;
}

function compiled(rule) {
  return normalizeConfig({ rules: [{ id: 'x', check: rule.check }] }).rules[0].check;
}

function confirmedRepo(t, text, files = {}) {
  const r = repo(t, { 'AGENTS.md': text, ...files });
  assert.equal(run(['init'], { cwd: r.root, home: r.home }).code, 0);
  assert.equal(run(['confirm', '--all'], { cwd: r.root, home: r.home }).code, 0);
  return r;
}

// ---- round-1 H1 examples that had no test, on the corpus sentences (fixed) ----------------

test('round2 H1 recheck: compliant actions on round-1 corpus sentences stay allowed even with every rule confirmed', (t) => {
  const cases = [
    // BerriAI/litellm
    ['- Before editing an existing PR\'s description, fetch its live body and edit that. Never push a copy saved earlier in the session or rebuilt from the template.\n', 'Bash', { command: 'git push -u origin fix/x' }],
    // kubernetes/kubernetes
    ['- When responding to a review, squash fixes back into the commits they are fixing. Never push a PR containing known-incorrect commits followed by fixups to those commits.\n', 'Bash', { command: 'git push origin fix/x' }],
    // vitest-dev/vitest
    ['- Never use unix-only commands like `rm -rf` or `cp -r` in package.json scripts; use a node script or rimraf.\n', 'Bash', { command: 'rm -rf /tmp/vitest-cache' }],
    // withastro/astro (now warn level, so never enforced)
    ['- Do not use `curl` to test HMR issues.\n', 'Bash', { command: 'curl -s https://example.com/health' }],
  ];
  for (const [text, tool, input] of cases) {
    const r = confirmedRepo(t, text);
    const h = preToolUse(r.root, tool, input, { home: r.home });
    assert.equal(h.denied, false, `${text.trim()}\n -> ${h.reason}`);
  }
  // PostHog/posthog: "update an existing doc under `docs/`" must not protect docs/
  const r = confirmedRepo(t, '- When a change touches user-facing behavior, update an existing doc under `docs/` whose scope covers that behavior in the same PR.\n', { 'docs/a.md': 'x\n' });
  assert.equal(preToolUse(r.root, 'Edit', { file_path: join(r.root, 'docs/a.md'), old_string: 'x', new_string: 'y' }, { home: r.home }).denied, false);
});

// ---- honesty: a check that covers only part of its rule -----------------------------------

test('round2 honesty: a check that covers only some of the things a rule bans says so (finding R2-M2)', () => {
  // astral-sh/uv AGENTS.md: the check covers panic!/unreachable!/.unwrap(), not unsafe code or clippy ignores.
  // prisma/prisma AGENTS.md: the check bans npm but not npx.
  for (const text of ['- AVOID using `panic!`, `unreachable!`, `.unwrap()`, unsafe code, and clippy rule ignores\n', '- Use `pnpm`, not `npm`. Never use `npx`.\n']) {
    const rules = rulesFor(text).filter((r) => r.check);
    assert.ok(rules.length >= 1, 'a check is written');
    const covered = rules.map((r) => JSON.stringify(r)).join(' ');
    // either the remainder is checked too, or the rule carries a visible "only part of this is checked" marker
    const npxChecked = /npx/.test(text) ? rules.some((r) => r.check.type === 'forbid_command' && compiled(r).regex.test('npx prisma generate')) : true;
    const unsafeChecked = /unsafe/.test(text) ? rules.some((r) => r.check.type === 'forbid_pattern' && compiled(r).regex.test('    unsafe { ptr.read() }')) : true;
    // init writes the marker as `not_checked:` in .rulecop.yml ("not_checked" in this JSON)
    assert.ok((npxChecked && unsafeChecked) || /partial|only part|covers only|not[ _]checked"?:/i.test(covered), `${text.trim()} -> ${covered}`);
  }
});

test('round2 honesty: a forbid_command never bans the command the same rule tells you to use (finding R2-L4)', () => {
  // oven-sh/bun CLAUDE.md: "Never use `bun test` or `bun <file>` directly - always use `bun bd test`"
  const rules = rulesFor('- **Never use `bun test` or `bun <file>` directly** - always use `bun bd test` or `bun bd <command>`. `bun bd` compiles & runs the debug build.\n');
  const bans = rules.filter((r) => r.check && r.check.type === 'forbid_command').map(compiled);
  assert.deepEqual(bans.filter((c) => c.regex.test('bun bd test')).map((c) => c.pattern), [], 'bans the required `bun bd test`');
});

test('round2 honesty (control): the confirm listing shows exactly what a wrong guess would block', (t) => {
  // biomejs/biome: a naming rule still produces a `find` ban; `confirm` must make that visible before anyone enables it
  const r = repo(t, { 'AGENTS.md': '- Name associated functions that return `Self` as constructors: `new`, `new_*`, or `from_*`. Don\'t use names like `find`, `get` or `lookup`.\n' });
  run(['init'], { cwd: r.root, home: r.home });
  const list = run(['confirm'], { cwd: r.root, home: r.home }).stdout;
  for (const m of list.matchAll(/hooks: blocks any shell command matching \/(.+)\/\n/g)) assert.ok(m[1].length > 0);
  assert.equal(preToolUse(r.root, 'Bash', { command: 'find . -name "*.rs"' }, { home: r.home }).denied, false, 'nothing is enforced before confirm');
});

// ---- README numbers --------------------------------------------------------------------

const cached = existsSync(join(ROOT, '.corpus-cache'));

test('round2 README: corpus and sample numbers in the README match a re-run (needs .corpus-cache: npm run corpus:fetch)', { skip: !cached && 'no .corpus-cache' }, () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  const node = (args) => execFileSync(process.execPath, [join(ROOT, 'scripts/corpus.js'), ...args], { cwd: ROOT, encoding: 'utf8' });
  const m = node(['measure']).match(/files: (\d+)\s+rules: (\d+)\s+checks: (\d+).*coverage: ([\d.]+)%/);
  assert.ok(readme.includes(`writes a check for ${m[3]} of ${Number(m[2]).toLocaleString('en-US')} rule-like lines (${m[4]}%)`), m[0]);
  const ev = (flag) => node(flag ? ['eval', flag] : ['eval']);
  const row = (out) => {
    const a = out.match(/correct checks: (\d+)\s+->\s+coverage of real rules ([\d.]+)% \((\d+)\/(\d+)\)/);
    const b = out.match(/lines given a check: (\d+)/);
    return { correct: +a[1], pct: Math.round(+a[2]), real: +a[4], given: +b[1] };
  };
  const tuning = row(ev());
  const holdout = row(ev('--holdout'));
  const tst = row(ev('--test'));
  assert.deepEqual([tuning.real, tuning.correct, tuning.given], [83, 21, 22]);
  assert.deepEqual([holdout.real, holdout.correct, holdout.given], [48, 9, 9]);
  assert.deepEqual([tst.real, tst.correct, tst.given], [45, 1, 5]);
  assert.match(readme, /\| test \| 45 \| 6 \| 1 \(2\.2%\) \| 1 of 5 \| current version/);
});
