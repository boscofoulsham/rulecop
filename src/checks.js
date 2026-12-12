import { relative, isAbsolute } from 'node:path';
import { matchesAny, normalizePath } from './glob.js';
import { readWorkingFile, readBaseFile, commitBefore, gitHooksFolder, hooksFolderLookup, realPath } from './git.js';
import { commitMessagesFromCommand } from './shell.js';
import { timedTest } from './regex-safety.js';
import { builtinViolation } from './bans.js';

// A tool call that never ran: refused by a hook (ours or another) or by the user.
// Claude Code puts the hook's reason / the refusal into the tool_result with is_error: true
// (https://code.claude.com/docs/en/hooks, "Exit code output").
function notExecuted(ev) {
  const r = ev.result;
  if (!r || !r.isError) return false;
  if (/^\s*Exit code \d+/i.test(r.text)) return false;
  return /\brulecop\b|PreToolUse|hook (?:error|blocked|denied)|doesn'?t want to proceed|was rejected|denied by|blocked by/i.test(r.text);
}

function blockedByRulecop(ev) {
  return notExecuted(ev) && /\brulecop\b/i.test(ev.result.text);
}

// An agent can name a file through a symlink to the repo while git reports the repo's real path:
// on macOS /tmp is /private/tmp and $TMPDIR (/var/folders/...) is /private/var/folders/..., and a
// linked folder (~/code -> /Volumes/work/code) does the same anywhere. Such a path is compared
// again with both sides' symlinks followed before it counts as outside the repo.
function toRepoPath(p, root) {
  const n = normalizePath(p);
  if (!isAbsolute(n) && !/^[A-Za-z]:\//.test(n)) return n;
  const rel = normalizePath(relative(root, n));
  if (!outsideRel(rel)) return rel;
  const real = normalizePath(relative(realPath(root), realPath(n)));
  return outsideRel(real) ? n : real;
}

// The path as written: relative to the repo if it is inside it as spelled, else unchanged (no
// symlinks followed). For messages that show the agent the path it used.
function writtenRepoPath(p, root) {
  const n = normalizePath(p);
  if (!isAbsolute(n) && !/^[A-Za-z]:\//.test(n)) return n;
  const rel = normalizePath(relative(root, n));
  return outsideRel(rel) ? n : rel;
}

function outsideRel(rel) {
  return rel === '..' || rel.startsWith('../') || isAbsolute(rel) || /^[A-Za-z]:/.test(rel);
}

function oneLine(s, max = 120) {
  const t = String(s).replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function time(ts) {
  if (!ts) return '';
  const m = String(ts).match(/T(\d\d:\d\d:\d\d)/);
  return m ? ` at ${m[1]}` : '';
}

function pass(rule, note) {
  return { rule, status: 'pass', evidence: [], note: note || null };
}
function fail(rule, evidence, note) {
  return { rule, status: 'fail', evidence, note: note || null };
}
function skip(rule, note) {
  return { rule, status: 'skip', evidence: [], note };
}

function fileInScope(path, check) {
  return matchesAny(path, check.paths) && !(check.exclude && check.exclude.length && matchesAny(path, check.exclude));
}

function lines(text) {
  return String(text ?? '').split(/\r?\n/);
}

/** Lines in `after` that aren't in `before` (multiset, compared trimmed). */
export function addedLines(before, after) {
  const pool = new Map();
  for (const l of lines(before)) pool.set(l.trim(), (pool.get(l.trim()) || 0) + 1);
  const out = [];
  for (const l of lines(after)) {
    const k = l.trim();
    const n = pool.get(k) || 0;
    if (n > 0) pool.set(k, n - 1);
    else out.push(l);
  }
  return out;
}

// The commit HEAD pointed at when the session started, so a Write over an existing file can be
// compared with what the file held before the agent touched it.
function sessionBase(ctx) {
  if (ctx._sessionBase !== undefined) return ctx._sessionBase;
  const first = ctx.transcript && ctx.transcript.events.find((e) => e.ts);
  ctx._sessionBase = first ? commitBefore(ctx.root, first.ts) : null;
  return ctx._sessionBase;
}

/** The lines an edit event added. Edit carries old_string/new_string; apply_patch only the + lines. */
export function agentAddedLines(ev, repoPath, ctx) {
  if (ev.addedOnly) return lines(ev.newText);
  if (ev.oldText !== undefined && ev.oldText !== null) return addedLines(ev.oldText, ev.newText);
  // a Write: everything is new unless the file existed before the session
  const base = ctx ? sessionBase(ctx) : null;
  const before = base ? readBaseFile(ctx.root, base, repoPath) : null;
  return before == null ? lines(ev.newText) : addedLines(before, ev.newText);
}

function forbidPattern(rule, ctx) {
  const { check } = rule;
  const evidence = [];
  const diffPaths = new Set(ctx.diff.files.map((f) => f.path));
  let scanned = 0;
  for (const f of ctx.diff.files) {
    if (f.binary || f.status === 'deleted' || !fileInScope(f.path, check)) continue;
    scanned += 1;
    for (const a of f.added) {
      check.regex.lastIndex = 0;
      if (check.regex.test(a.text)) evidence.push({ where: `${f.path}:${a.line}`, what: oneLine(a.text) });
    }
  }
  // Edits the agent made that are no longer in the diff (e.g. already committed): only lines the
  // agent added (not the unchanged context an Edit carries, not what a Write kept from the old
  // file), and only if they are still in the file today, so code the agent later removed isn't flagged.
  if (ctx.transcript) {
    const seen = new Set(evidence.map((e) => `${e.where}`));
    for (const ev of ctx.transcript.events) {
      if (ev.kind !== 'edit' || notExecuted(ev) || (ev.result && ev.result.isError)) continue;
      const path = toRepoPath(ev.path, ctx.root);
      if (diffPaths.has(path) || !fileInScope(path, check)) continue;
      const current = readWorkingFile(ctx.root, path);
      if (current == null) continue;
      const curLines = current.split('\n');
      for (const line of agentAddedLines(ev, path, ctx)) {
        check.regex.lastIndex = 0;
        if (!line.trim() || !check.regex.test(line)) continue;
        const idx = curLines.findIndex((l) => l.trim() === line.trim());
        if (idx === -1) continue;
        const where = `${path}:${idx + 1}`;
        if (seen.has(where)) continue;
        seen.add(where);
        evidence.push({ where, what: `${oneLine(line)} (agent ${ev.tool}, already committed)` });
      }
    }
  }
  if (evidence.length) return fail(rule, evidence);
  return pass(rule, scanned ? `${scanned} changed file${scanned === 1 ? '' : 's'} scanned` : 'no matching changed files');
}

function requirePattern(rule, ctx) {
  const { check } = rule;
  const evidence = [];
  let scanned = 0;
  for (const f of ctx.diff.files) {
    if (f.binary || f.status === 'deleted' || !fileInScope(f.path, check)) continue;
    if (check.onlyNewFiles && f.status !== 'added') continue;
    const content = readWorkingFile(ctx.root, f.path);
    if (content == null) continue;
    scanned += 1;
    check.regex.lastIndex = 0;
    if (!check.regex.test(content)) evidence.push({ where: f.path, what: `missing /${check.pattern}/` });
  }
  if (evidence.length) return fail(rule, evidence);
  return pass(rule, scanned ? `${scanned} changed file${scanned === 1 ? '' : 's'} checked` : 'no matching changed files');
}

/**
 * Does a forbid_command check match a command line? Built-in bans parse the command (bans.js);
 * a regex runs on the text with line continuations joined, as the shell would. With `timed`, the
 * regex runs with a time limit and null means it ran out of time.
 */
export function commandMatches(check, command, { timed = false, deadline, root, cwd, realpath, exists, hooksFolder, hooksFolderAt } = {}) {
  const text = String(command ?? '');
  if (check.bans && builtinViolation(check.bans, text, { root, cwd, realpath, exists, hooksFolder, hooksFolderAt })) return true;
  if (!check.regex) return false;
  const joined = text.replace(/\\\r?\n/g, '');
  if (timed) return timedTest(check.regex, joined, 250, { deadline });
  check.regex.lastIndex = 0;
  return check.regex.test(joined);
}

function forbidCommand(rule, ctx) {
  if (!ctx.transcript) return skip(rule, 'no agent session found (pass --transcript)');
  const evidence = [];
  let blocked = 0;
  // the folder git runs this repo's hooks from, for skip-hooks (looked up once, only if needed)
  let hooks;
  const hooksFolder = ctx.root ? () => (hooks === undefined ? (hooks = gitHooksFolder(ctx.root)) : hooks) : undefined;
  // and of the repo a `git -C <dir>` points at, looked up only for a git command that sets core.hooksPath
  const hooksFolderAt = ctx.root ? hooksFolderLookup() : undefined;
  for (const ev of ctx.transcript.events) {
    if (ev.kind !== 'command') continue;
    if (!commandMatches(rule.check, ev.command, { root: ctx.root, cwd: ev.cwd, hooksFolder, hooksFolderAt })) continue;
    if (notExecuted(ev)) {
      if (blockedByRulecop(ev)) blocked += 1;
      continue;
    }
    evidence.push({ where: `${ev.tool}${time(ev.ts)}`, what: oneLine(ev.command) });
  }
  const note = blocked ? `${blocked} attempt${blocked === 1 ? '' : 's'} blocked by the rulecop hook` : null;
  return evidence.length ? fail(rule, evidence, note) : pass(rule, note || 'not run in session');
}

// Files changed in the diff plus files the agent edited in the session (repo-relative).
function changedPaths(ctx) {
  const set = new Set(ctx.diff.files.map((f) => f.path));
  if (ctx.transcript) {
    for (const ev of ctx.transcript.events) {
      if (ev.kind === 'edit' && !notExecuted(ev) && !(ev.result && ev.result.isError)) set.add(toRepoPath(ev.path, ctx.root));
    }
  }
  return [...set];
}

function requireCommand(rule, ctx) {
  const { check } = rule;
  if (check.whenChanged && check.whenChanged.length) {
    const hits = changedPaths(ctx).filter((p) => matchesAny(p, check.whenChanged));
    if (!hits.length) return pass(rule, `not needed: nothing changed matches ${check.whenChanged.join(', ')}`);
  }
  if (!ctx.transcript) return skip(rule, 'no agent session found (pass --transcript)');
  const events = ctx.transcript.events;
  const label = check.label || check.pattern;
  const isEdit = (ev) => ev.kind === 'edit' && !notExecuted(ev) && !(ev.result && ev.result.isError);
  const matches = (ev) => {
    if (ev.kind !== 'command' || notExecuted(ev)) return false;
    check.regex.lastIndex = 0;
    return check.regex.test(ev.command);
  };
  if (check.beforeFirstEdit) {
    const first = events.findIndex(isEdit);
    if (first === -1) return pass(rule, 'agent made no file edits in the session');
    const ran = events.slice(0, first).find(matches);
    if (ran) return pass(rule, `ran \`${oneLine(ran.command, 60)}\`${time(ran.ts)} before the first edit`);
    const e = events[first];
    return fail(rule, [{ where: `first edit: ${toRepoPath(e.path, ctx.root)} (${e.tool}${time(e.ts)})`, what: `\`${label}\` was not run before it` }]);
  }
  let lastEdit = -1;
  events.forEach((ev, i) => {
    if (isEdit(ev)) lastEdit = i;
  });
  if (lastEdit === -1) return pass(rule, 'agent made no file edits in the session');
  const edit = events[lastEdit];
  let ranButFailed = null;
  for (let i = lastEdit + 1; i < events.length; i++) {
    const ev = events[i];
    if (!matches(ev)) continue;
    if (check.mustSucceed && ev.result && ev.result.isError) {
      ranButFailed = ev;
      continue;
    }
    return pass(rule, `ran \`${oneLine(ev.command, 60)}\`${time(ev.ts)} after the last edit`);
  }
  const editWhere = `last edit: ${toRepoPath(edit.path, ctx.root)} (${edit.tool}${time(edit.ts)})`;
  if (ranButFailed) {
    return fail(rule, [{ where: editWhere, what: `\`${oneLine(ranButFailed.command, 60)}\` ran after it but failed` }]);
  }
  return fail(rule, [{ where: editWhere, what: `\`${label}\` was not run after it` }]);
}

function requireCompanion(rule, ctx) {
  const { check } = rule;
  const changed = changedPaths(ctx);
  const triggers = changed.filter((p) => matchesAny(p, check.when) && !(check.whenExclude.length && matchesAny(p, check.whenExclude)));
  if (!triggers.length) return pass(rule, 'no changed files that need a companion change');
  const companions = changed.filter((p) => matchesAny(p, check.with));
  if (companions.length) return pass(rule, `${companions[0]}${companions.length > 1 ? ` and ${companions.length - 1} more` : ''} changed too`);
  return fail(rule, [{ where: triggers.slice(0, 3).join(', ') + (triggers.length > 3 ? ` +${triggers.length - 3}` : ''), what: `changed, but nothing matching ${check.with.join(', ')} did` }]);
}

function maxFileLines(rule, ctx) {
  const { check } = rule;
  const evidence = [];
  let scanned = 0;
  for (const f of ctx.diff.files) {
    if (f.binary || f.status === 'deleted' || !fileInScope(f.path, check)) continue;
    const content = readWorkingFile(ctx.root, f.path);
    if (content == null) continue;
    scanned += 1;
    const n = content.split('\n').length - (content.endsWith('\n') ? 1 : 0);
    if (n <= check.max) continue;
    // a file that was already over the limit only fails if it grew
    const before = f.status === 'added' ? null : readBaseFile(ctx.root, ctx.diff.baseRef, f.oldPath || f.path);
    const was = before == null ? 0 : before.split('\n').length - (before.endsWith('\n') ? 1 : 0);
    if (was > check.max && n <= was) continue;
    evidence.push({ where: f.path, what: `${n} lines (limit ${check.max}${was > check.max ? `, was ${was}` : ''})` });
  }
  if (evidence.length) return fail(rule, evidence);
  return pass(rule, scanned ? `${scanned} changed file${scanned === 1 ? '' : 's'} within ${check.max} lines` : 'no matching changed files');
}

const GIT_SUBJECT = /^(?:Merge (?:branch|branches|pull request|remote-tracking branch|tag|commit) |Merge [0-9a-f]{7,40}|Merged? in |Revert "|(?:fixup|squash|amend)! )/;

function gitGenerated(m) {
  return m.merge || GIT_SUBJECT.test(m.message);
}

function commitMessage(rule, ctx) {
  const { check } = rule;
  const msgs = [];
  for (const c of ctx.diff.commits || []) msgs.push({ where: `commit ${c.sha}`, message: c.message, merge: c.parents > 1 });
  if (ctx.transcript) {
    for (const ev of ctx.transcript.events) {
      if (ev.kind !== 'command' || notExecuted(ev) || (ev.result && ev.result.isError)) continue;
      for (const m of commitMessagesFromCommand(ev.command)) msgs.push({ where: `git commit${time(ev.ts)}`, message: m });
    }
  }
  if (!msgs.length) {
    if (!ctx.transcript && !(ctx.diff.commits || []).length) return skip(rule, 'no commits to check (use --last-commit, --base or a session)');
    return pass(rule, 'no commits made');
  }
  const evidence = [];
  for (const m of msgs) {
    const text = check.scope === 'subject' ? m.message.split('\n')[0] : m.message;
    if (check.forbid) {
      check.forbid.lastIndex = 0;
      const hit = text.match(check.forbid);
      if (hit) evidence.push({ where: m.where, what: `has "${oneLine(hit[0], 60)}": ${oneLine(m.message.split('\n')[0], 60)}` });
    }
    // git writes merge and revert subjects itself, and fixup!/squash! commits get folded away;
    // commitlint skips the same ones by default (https://commitlint.js.org/reference/configuration.html)
    if (check.require && !gitGenerated(m)) {
      check.require.lastIndex = 0;
      if (!check.require.test(text)) evidence.push({ where: m.where, what: `doesn't match /${check.pattern}/: ${oneLine(m.message.split('\n')[0], 60)}` });
    }
  }
  if (evidence.length) return fail(rule, evidence);
  return pass(rule, `${msgs.length} commit message${msgs.length === 1 ? '' : 's'} checked`);
}

function judge(rule, ctx) {
  if (!ctx.judge) return skip(rule, 'judge rule: needs --llm to run');
  const r = ctx.judge(rule);
  if (!r) return skip(rule, 'judge could not decide');
  if (r.verdict === 'pass') return pass(rule, r.reason);
  if (r.verdict === 'fail') return fail(rule, [{ where: r.quote ? `"${oneLine(r.quote, 80)}"` : 'session', what: r.reason }]);
  return skip(rule, `judge unsure: ${r.reason}`);
}

function protectPath(rule, ctx) {
  const { check } = rule;
  const evidence = [];
  const seen = new Set();
  let blocked = 0;
  for (const f of ctx.diff.files) {
    if (check.onlyNewFiles && f.status !== 'added') continue;
    if (matchesAny(f.path, check.paths)) {
      seen.add(f.path);
      evidence.push({ where: f.path, what: `${f.status} (${ctx.diff.label})` });
    } else if (f.status === 'renamed' && f.oldPath && matchesAny(f.oldPath, check.paths)) {
      // moving a protected file out of its folder changes it too
      seen.add(f.oldPath);
      evidence.push({ where: f.oldPath, what: `moved to ${f.path} (${ctx.diff.label})` });
    }
  }
  if (ctx.transcript) {
    for (const ev of ctx.transcript.events) {
      if (ev.kind !== 'edit') continue;
      if (check.onlyNewFiles && ev.tool !== 'Write' && ev.tool !== 'write_file') continue;
      const path = toRepoPath(ev.path, ctx.root);
      if (!matchesAny(path, check.paths, { nocase: true })) continue;
      if (check.onlyNewFiles && ctx.diff.files.some((f) => f.path === path && f.status !== 'added')) continue;
      if (notExecuted(ev)) {
        if (blockedByRulecop(ev)) blocked += 1;
        continue;
      }
      if (seen.has(path)) continue;
      seen.add(path);
      evidence.push({ where: path, what: `edited by agent (${ev.tool}${time(ev.ts)})` });
    }
  }
  const note = blocked ? `${blocked} edit${blocked === 1 ? '' : 's'} blocked by the rulecop hook` : null;
  return evidence.length ? fail(rule, evidence, note) : pass(rule, note || 'not touched');
}

const EVALUATORS = {
  forbid_pattern: forbidPattern,
  require_pattern: requirePattern,
  forbid_command: forbidCommand,
  require_command: requireCommand,
  protect_path: protectPath,
  require_companion: requireCompanion,
  max_file_lines: maxFileLines,
  commit_message: commitMessage,
  judge,
};

/** ctx: { root, diff: { label, files }, transcript: { path, agent, events } | null } */
export function evaluate(config, ctx) {
  return config.rules.map((rule) => {
    if (rule.manual) return { rule, status: 'manual', evidence: [], note: rule.manual };
    const r = EVALUATORS[rule.check.type](rule, ctx);
    // warn-level rules (soft wording like "prefer") never fail the run
    if (r.status === 'fail' && rule.check.level === 'warn') r.status = 'warn';
    // a check that covers only part of its rule never reports a plain pass for the whole rule
    if (r.status === 'pass' && rule.notChecked) r.status = 'partial';
    return r;
  });
}

export function summarize(results) {
  const s = { pass: 0, partial: 0, fail: 0, warn: 0, skip: 0, manual: 0 };
  for (const r of results) s[r.status] += 1;
  return s;
}

// Checks the agent can still fix in the same turn. A forbidden command that already ran can't be undone.
export function fixable(result) {
  return result.status === 'fail' && result.rule.check && !['forbid_command', 'commit_message', 'judge'].includes(result.rule.check.type);
}

// ---- single tool call checks, used by the PreToolUse hook --------------------

// What the hooks may enforce: only rules a person confirmed (`confirmed: true`), never warn-level ones.
// `init`'s output is a guess until someone has read it.
export function enforcedByHooks(rule) {
  return !!(rule.check && rule.confirmed === true && rule.check.level !== 'warn');
}

/**
 * forbid_command rules the command breaks. Regexes run with a time limit (all of them together
 * stop at `deadline`); a rule that runs out of time is passed to onSlow, and the caller decides
 * (the PreToolUse hook blocks: a confirmed rule it couldn't check fails closed).
 */
export function commandViolations(config, command, { onSlow, deadline, root, cwd, realpath, exists, hooksFolder, hooksFolderAt } = {}) {
  const out = [];
  for (const rule of config.rules) {
    if (!enforcedByHooks(rule) || rule.check.type !== 'forbid_command') continue;
    const hit = commandMatches(rule.check, command, { timed: true, deadline, root, cwd, realpath, exists, hooksFolder, hooksFolderAt });
    if (hit === null && onSlow) onSlow(rule);
    if (hit) out.push(rule);
  }
  return out;
}

/**
 * protect_path rules an edit to any of `repoPaths` breaks. isNew: the file doesn't exist yet (for
 * only_new_files). Matched without regard to case: on macOS and Windows `Prisma/Migrations/x.sql`
 * is the same file as `prisma/migrations/x.sql`.
 */
export function pathViolations(config, repoPaths, { isNew = true } = {}) {
  const paths = [].concat(repoPaths);
  const out = [];
  for (const rule of config.rules) {
    if (!enforcedByHooks(rule) || rule.check.type !== 'protect_path') continue;
    if (rule.check.onlyNewFiles && !isNew) continue;
    if (paths.some((p) => matchesAny(p, rule.check.paths, { nocase: true }))) out.push(rule);
  }
  return out;
}

export { toRepoPath, writtenRepoPath };
