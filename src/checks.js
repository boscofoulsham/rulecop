import { relative, isAbsolute } from 'node:path';
import { matchesAny, normalizePath } from './glob.js';
import { readWorkingFile } from './git.js';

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

function toRepoPath(p, root) {
  const n = normalizePath(p);
  if (!isAbsolute(n) && !/^[A-Za-z]:\//.test(n)) return n;
  const rel = normalizePath(relative(root, n));
  return rel.startsWith('..') ? n : rel;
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
  // Edits the agent made that are no longer in the diff (e.g. already committed): only count
  // lines that are still in the file today, so code the agent later removed isn't flagged.
  if (ctx.transcript) {
    const seen = new Set(evidence.map((e) => `${e.where}`));
    for (const ev of ctx.transcript.events) {
      if (ev.kind !== 'edit' || notExecuted(ev) || (ev.result && ev.result.isError)) continue;
      const path = toRepoPath(ev.path, ctx.root);
      if (diffPaths.has(path) || !fileInScope(path, check)) continue;
      const current = readWorkingFile(ctx.root, path);
      if (current == null) continue;
      const curLines = current.split('\n');
      for (const line of String(ev.newText).split('\n')) {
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

function forbidCommand(rule, ctx) {
  if (!ctx.transcript) return skip(rule, 'no agent session found (pass --transcript)');
  const evidence = [];
  let blocked = 0;
  for (const ev of ctx.transcript.events) {
    if (ev.kind !== 'command') continue;
    rule.check.regex.lastIndex = 0;
    if (!rule.check.regex.test(ev.command)) continue;
    if (notExecuted(ev)) {
      if (blockedByRulecop(ev)) blocked += 1;
      continue;
    }
    evidence.push({ where: `${ev.tool}${time(ev.ts)}`, what: oneLine(ev.command) });
  }
  const note = blocked ? `${blocked} attempt${blocked === 1 ? '' : 's'} blocked by the rulecop hook` : null;
  return evidence.length ? fail(rule, evidence, note) : pass(rule, note || 'not run in session');
}

function requireCommand(rule, ctx) {
  if (!ctx.transcript) return skip(rule, 'no agent session found (pass --transcript)');
  const events = ctx.transcript.events;
  let lastEdit = -1;
  events.forEach((ev, i) => {
    if (ev.kind === 'edit' && !notExecuted(ev) && !(ev.result && ev.result.isError)) lastEdit = i;
  });
  if (lastEdit === -1) return pass(rule, 'agent made no file edits in the session');
  const edit = events[lastEdit];
  const label = rule.check.label || rule.check.pattern;
  let ranButFailed = null;
  for (let i = lastEdit + 1; i < events.length; i++) {
    const ev = events[i];
    if (ev.kind !== 'command' || notExecuted(ev)) continue;
    rule.check.regex.lastIndex = 0;
    if (!rule.check.regex.test(ev.command)) continue;
    if (rule.check.mustSucceed && ev.result && ev.result.isError) {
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

function protectPath(rule, ctx) {
  const { check } = rule;
  const evidence = [];
  const seen = new Set();
  let blocked = 0;
  for (const f of ctx.diff.files) {
    if (matchesAny(f.path, check.paths)) {
      seen.add(f.path);
      evidence.push({ where: f.path, what: `${f.status} (${ctx.diff.label})` });
    }
  }
  if (ctx.transcript) {
    for (const ev of ctx.transcript.events) {
      if (ev.kind !== 'edit') continue;
      const path = toRepoPath(ev.path, ctx.root);
      if (!matchesAny(path, check.paths)) continue;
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
};

/** ctx: { root, diff: { label, files }, transcript: { path, agent, events } | null } */
export function evaluate(config, ctx) {
  return config.rules.map((rule) => {
    if (rule.manual) return { rule, status: 'manual', evidence: [], note: rule.manual };
    return EVALUATORS[rule.check.type](rule, ctx);
  });
}

export function summarize(results) {
  const s = { pass: 0, fail: 0, skip: 0, manual: 0 };
  for (const r of results) s[r.status] += 1;
  return s;
}

// Checks the agent can still fix in the same turn. A forbidden command that already ran can't be undone.
export function fixable(result) {
  return result.status === 'fail' && result.rule.check && result.rule.check.type !== 'forbid_command';
}

// ---- single tool call checks, used by the PreToolUse hook --------------------

export function commandViolations(config, command) {
  const out = [];
  for (const rule of config.rules) {
    if (!rule.check || rule.check.type !== 'forbid_command') continue;
    rule.check.regex.lastIndex = 0;
    if (rule.check.regex.test(command)) out.push(rule);
  }
  return out;
}

export function pathViolations(config, repoPath) {
  const out = [];
  for (const rule of config.rules) {
    if (!rule.check || rule.check.type !== 'protect_path') continue;
    if (matchesAny(repoPath, rule.check.paths)) out.push(rule);
  }
  return out;
}

export { toRepoPath };
