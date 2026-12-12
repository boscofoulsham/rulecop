// An agent can name the repo's files through a symlink while git reports the repo's real path.
// On macOS this is the default for temp folders: $TMPDIR is /var/folders/... and /tmp is /tmp, but
// both are symlinks into /private, and `git rev-parse --show-toplevel` prints /private/...; a
// linked folder (~/code -> /Volumes/work/code) does the same on any OS. `rulecop check` used to
// treat such a path as outside the repo, so an edit the agent had already committed was missed
// (found by the macOS CI job: fixes.test.js H2 failed there and passed on Linux).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { symlinkSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { toRepoPath, writtenRepoPath } from '../src/checks.js';
import { preToolDecision } from '../src/hooks.js';
import { normalizeConfig } from '../src/config.js';
import { repo, run, write, transcript, checkJson } from './review/helpers.js';

// The repo reached through a symlink, with its real path, as on macOS.
function linkedRepo(t, instructions, files) {
  const r = repo(t, { 'CLAUDE.md': instructions, ...files });
  const real = realpathSync.native(r.root);
  const link = join(r.base, 'linked');
  symlinkSync(real, link);
  assert.equal(run(['init'], { cwd: real, home: r.home }).code, 0);
  return { ...r, real, link };
}

const commitAll = (cwd, msg) => execFileSync('git', ['commit', '-qam', msg], { cwd, stdio: 'ignore' });

test('toRepoPath: a path through a symlink to the repo is read relative to the repo', (t) => {
  const r = linkedRepo(t, '- Never use `any`.\n', { 'src/a.ts': 'x\n' });
  assert.equal(toRepoPath(join(r.link, 'src', 'a.ts'), r.real), 'src/a.ts');
  assert.equal(toRepoPath(join(r.real, 'src', 'a.ts'), r.link), 'src/a.ts');
  // a file that doesn't exist yet (a Write that made it, later deleted): its folder is followed
  assert.equal(toRepoPath(join(r.link, 'src', 'new', 'b.ts'), r.real), 'src/new/b.ts');
  // still outside: a sibling folder, and the folder above
  const outside = join(r.base, 'home', 'x.ts');
  assert.equal(toRepoPath(outside, r.real), outside.replace(/\\/g, '/'));
  assert.equal(toRepoPath(r.base, r.real), r.base.replace(/\\/g, '/'));
  // a name that starts with two dots is inside
  assert.equal(toRepoPath(join(r.real, '..env'), r.real), '..env');
});

test('check: a committed edit made through a symlinked path is still caught (forbid_pattern)', (t) => {
  const r = linkedRepo(t, '- Never use `any`; use `unknown`.\n', { 'src/old.ts': 'export const y = 2;\n' });
  write(r.real, 'src/old.ts', 'export const y = 2;\nexport const z: any = 4;\n');
  commitAll(r.real, 'z');
  const tp = transcript(join(r.base, 's.jsonl'), r.link, [{ edit: join(r.link, 'src/old.ts'), old: 'export const y = 2;', new: 'export const y = 2;\nexport const z: any = 4;' }]);
  const c = checkJson(r.real, r.home, ['--transcript', tp]);
  assert.equal(c.status['no-any'], 'fail', c.stdout + c.stderr);
  assert.deepEqual(c.report.results.find((x) => x.id === 'no-any').evidence.map((e) => e.where), ['src/old.ts:2']);
});

test('check: an edit to a protected file through a symlinked path is reported (protect_path)', (t) => {
  const r = linkedRepo(t, '- `prisma/migrations/` is generated. Never edit migration files.\n', { 'prisma/migrations/001.sql': 'create table a();\n' });
  write(r.real, 'prisma/migrations/001.sql', 'create table b();\n');
  commitAll(r.real, 'edit migration');
  const tp = transcript(join(r.base, 's.jsonl'), r.link, [{ write: join(r.link, 'prisma/migrations/001.sql'), content: 'create table b();\n' }]);
  const c = checkJson(r.real, r.home, ['--transcript', tp]);
  const res = c.report.results.find((x) => x.status === 'fail');
  assert.ok(res, c.stdout + c.stderr);
  assert.deepEqual(res.evidence.map((e) => e.where), ['prisma/migrations/001.sql']);
});

test('hook: a denial for a path written through a link to the repo shows the path as written and where it goes', (t) => {
  const r = linkedRepo(t, '- Never use `any`.\n', { 'prisma/migrations/001.sql': 'x\n', 'prisma/x.txt': 'x\n' });
  symlinkSync(join(r.real, 'prisma'), join(r.real, 'inlink'));
  const cfg = normalizeConfig({ rules: [{ id: 'mig', rule: 'Never edit migrations.', confirmed: true, check: { type: 'protect_path', paths: ['prisma/migrations/**'] } }] });
  const note = (file, root) => {
    const reason = preToolDecision(cfg, { tool_name: 'Write', tool_input: { file_path: file, content: 'y' }, cwd: root }, root);
    assert.ok(reason, file);
    return reason.match(/^- mig: .*\[(.*)\]$/m)[1];
  };
  const viaLink = join(r.link, 'prisma', 'migrations', '001.sql');
  const fwd = (p) => p.replace(/\\/g, '/');
  assert.equal(writtenRepoPath(viaLink, r.real), fwd(viaLink));
  assert.equal(note(viaLink, r.real), `${fwd(viaLink)} -> prisma/migrations/001.sql`);
  // the real path under the link root, and an in-repo link: written form first, then the real one
  assert.equal(note(join(r.real, 'prisma', 'migrations', '001.sql'), r.link), `${fwd(join(r.real, 'prisma', 'migrations', '001.sql'))} -> prisma/migrations/001.sql`);
  assert.equal(note(join(r.real, 'inlink', 'migrations', '001.sql'), r.real), 'inlink/migrations/001.sql -> prisma/migrations/001.sql');
  // written the way the root is spelled: no arrow
  assert.equal(note(join(r.real, 'prisma', 'migrations', '001.sql'), r.real), 'prisma/migrations/001.sql');
  assert.equal(note(join(r.link, 'prisma', 'migrations', '001.sql'), r.link), 'prisma/migrations/001.sql');
});
