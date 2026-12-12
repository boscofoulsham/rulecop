// Hook install + runtime for Claude Code, Codex CLI and Gemini CLI.
//
// Claude Code  https://code.claude.com/docs/en/hooks
//   settings: .claude/settings.json | .claude/settings.local.json | ~/.claude/settings.json
//   { "hooks": { "PreToolUse": [{ "matcher": "Bash|Edit", "hooks": [{ "type": "command", "command": "...", "timeout": 30 }] }],
//                "Stop": [{ "hooks": [ ... ] }] } }          timeout is in seconds; Stop takes no matcher
//   PreToolUse deny: { "hookSpecificOutput": { "hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "..." } }
//   Stop block:      { "decision": "block", "reason": "..." }; stdin has stop_hook_active; 8-continuation cap
//   systemMessage:   warning shown to the user (universal output field)
// Codex CLI    https://developers.openai.com/codex/hooks (served from learn.chatgpt.com/docs/hooks)
//   .codex/hooks.json, same event/matcher/handler shape; tool names Bash and apply_patch, both send tool_input.command;
//   same PreToolUse deny and Stop { decision: "block" } output; Stop must print JSON when exiting 0;
//   project hooks must be reviewed and trusted with /hooks before they run.
// Gemini CLI   https://geminicli.com/docs/hooks/reference/
//   .gemini/settings.json, events BeforeTool / AfterAgent; matcher is a regex; timeout is in milliseconds;
//   output { "decision": "deny", "reason": "..." }; AfterAgent deny forces a retry with reason as the new prompt.
//   shell tool is run_shell_command; file tools write_file and replace take tool_input.file_path.

import { existsSync, readFileSync, writeFileSync, mkdirSync, realpathSync, lstatSync, unlinkSync, readdirSync, rmdirSync } from 'node:fs';
import { join, dirname, basename, isAbsolute, resolve, relative, delimiter } from 'node:path';
import { homedir } from 'node:os';
import { commandViolations, pathViolations, toRepoPath, enforcedByHooks } from './checks.js';
import { gitHooksFolder, hooksFolderLookup } from './git.js';
import { runWithin } from './regex-safety.js';
import { parseApplyPatch } from './transcripts/codex.js';
import { shellJoin } from './shell.js';
import { tooComplex } from './bans.js';

export const AGENTS = ['claude', 'codex', 'gemini'];

/** A settings file rulecop won't touch (bad JSON, unexpected shape); printed without a stack trace. */
export class HookConfigError extends Error {}
const MARK = 'rulecop';

export function defaultCommand(version) {
  return `npx -y rulecop@${version}`;
}

// How each agent spells "this project's root" inside a hook command:
//   Claude Code: ${CLAUDE_PROJECT_DIR} placeholder / env var (https://code.claude.com/docs/en/hooks, "Reference scripts by path")
//   Codex:       $(git rev-parse --show-toplevel), as in its hooks.json example (https://developers.openai.com/codex/hooks)
//   Gemini CLI:  $GEMINI_PROJECT_DIR, as in its settings example (https://geminicli.com/docs/hooks/)
const PROJECT_DIR = { claude: '${CLAUDE_PROJECT_DIR}', codex: '$(git rev-parse --show-toplevel)', gemini: '$GEMINI_PROJECT_DIR' };

/**
 * Pick the command a hook should run, fastest first:
 *   1. rulecop installed in this project (node_modules/.bin), referenced from the project root
 *   2. rulecop on PATH (a global install), by absolute path; npx's temporary bin dirs don't count
 *   3. npx -y rulecop@<version> (downloads on first use, adds startup time to every tool call)
 */
export function resolveHookCommand(agent, root, { scope = 'project', version, env = process.env } = {}) {
  const local = join(root, 'node_modules', '.bin', 'rulecop');
  if (scope !== 'user' && existsSync(local)) {
    return { command: `"${PROJECT_DIR[agent]}/node_modules/.bin/rulecop"`, kind: 'local', bin: `${PROJECT_DIR[agent]}/node_modules/.bin/rulecop`, why: `found ${relative(root, local)}` };
  }
  for (const dir of (env.PATH || '').split(delimiter)) {
    if (!dir || /[\\/]_npx[\\/]|[\\/]\.npm[\\/]|node_modules[\\/]\.bin/.test(dir)) continue;
    const p = join(dir, 'rulecop');
    if (existsSync(p)) {
      let real = p;
      try {
        real = realpathSync(p);
      } catch {
        // keep p
      }
      if (/[\\/]_npx[\\/]/.test(real)) continue;
      return { command: `"${p}"`, kind: 'global', why: `found ${p} on PATH` };
    }
  }
  return { command: defaultCommand(version), kind: 'npx', why: 'no local or global install found; npx downloads it on first use' };
}

// no apostrophes or double quotes: the text sits inside quotes in a shell command
export const NOT_INSTALLED = 'rulecop is not installed in this project (no node_modules/.bin/rulecop), so its hook checked nothing. Run npm install.';

/**
 * The command string for one hook. A project-local install is wrapped so that a teammate who
 * cloned the repo but hasn't run npm install gets one clear warning (as systemMessage, which
 * Claude Code, Codex and Gemini CLI all show to the user) and the tool call goes ahead, instead
 * of "sh: not found" on every call. Hooks run through sh -c (Git Bash on Windows):
 * https://code.claude.com/docs/en/hooks ("Shell form").
 */
export function hookCommand(resolved, agent, sub) {
  const r = typeof resolved === 'string' ? { command: resolved } : resolved;
  if (r.kind !== 'local' || !r.bin) return `${r.command} hook ${sub} --agent ${agent}`;
  const msg = JSON.stringify({ systemMessage: NOT_INSTALLED });
  return `r="${r.bin}"; if [ -x "$r" ]; then "$r" hook ${sub} --agent ${agent}; else echo "${NOT_INSTALLED}" >&2; echo '${msg}'; fi`;
}

export function settingsTarget(agent, root, scope = 'project', env = process.env) {
  const home = env.HOME || homedir();
  if (agent === 'claude') {
    if (scope === 'user') return join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'settings.json');
    if (scope === 'local') return join(root, '.claude', 'settings.local.json');
    return join(root, '.claude', 'settings.json');
  }
  if (agent === 'codex') {
    if (scope === 'user') return join(env.CODEX_HOME || join(home, '.codex'), 'hooks.json');
    return join(root, '.codex', 'hooks.json');
  }
  if (agent === 'gemini') {
    if (scope === 'user') return join(home, '.gemini', 'settings.json');
    return join(root, '.gemini', 'settings.json');
  }
  throw new Error(`unknown agent "${agent}" (use ${AGENTS.join(', ')})`);
}

/** The hook groups rulecop adds, per agent. `cmd` is a command string or resolveHookCommand()'s result. */
export function hookEntries(agent, cmd) {
  const h = (sub, timeout) => ({ type: 'command', command: hookCommand(cmd, agent, sub), timeout });
  if (agent === 'claude') {
    return {
      PreToolUse: { matcher: 'Bash|PowerShell|Edit|Write|NotebookEdit', hooks: [h('pre-tool-use', 30)] },
      Stop: { hooks: [h('stop', 120)] },
    };
  }
  if (agent === 'codex') {
    return {
      PreToolUse: { matcher: 'Bash|apply_patch', hooks: [{ ...h('pre-tool-use', 30), statusMessage: 'rulecop: checking rules' }] },
      Stop: { hooks: [{ ...h('stop', 120), statusMessage: 'rulecop: checking rules' }] },
    };
  }
  return {
    BeforeTool: { matcher: 'run_shell_command|write_file|replace', hooks: [{ name: 'rulecop-pre-tool', ...h('pre-tool-use', 30000) }] },
    AfterAgent: { hooks: [{ name: 'rulecop-after-agent', ...h('stop', 120000) }] },
  };
}

function isOurs(group) {
  return group && Array.isArray(group.hooks) && group.hooks.some((x) => x && typeof x.command === 'string' && x.command.includes(MARK) && / hook (pre-tool-use|stop)\b/.test(x.command));
}

function readJson(path) {
  if (!existsSync(path)) return { exists: false, data: {} };
  const text = readFileSync(path, 'utf8');
  if (!text.trim()) return { exists: true, data: {}, text };
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new HookConfigError(`${path} is not valid JSON (${err.message}); not touching it`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new HookConfigError(`${path} is not a JSON object; not touching it`);
  return { exists: true, data, text };
}

// keep the file's own indentation (2 spaces, 4 spaces or tabs)
function indentOf(text) {
  const m = text && text.match(/^[{[]\s*?\n([ \t]+)\S/);
  return m ? m[1] : 2;
}

/** Returns { before, after, changed, empty } without writing anything. */
export function planInstall(agent, path, cmd, { remove = false } = {}) {
  const { exists, data, text } = readJson(path);
  const after = JSON.parse(JSON.stringify(data));
  if (after.hooks !== undefined && (typeof after.hooks !== 'object' || after.hooks === null || Array.isArray(after.hooks))) {
    throw new HookConfigError(`${path}: "hooks" is not an object; not touching it`);
  }
  after.hooks = after.hooks || {};
  for (const event of Object.keys(hookEntries(agent, 'x'))) {
    const v = after.hooks[event];
    if (v !== undefined && !Array.isArray(v)) throw new HookConfigError(`${path}: hooks.${event} should be a list of hook groups, but it is ${v === null ? 'null' : typeof v}; fix it by hand, rulecop won't touch it`);
  }
  for (const event of Object.keys(after.hooks)) {
    if (Array.isArray(after.hooks[event])) {
      after.hooks[event] = after.hooks[event].filter((g) => !isOurs(g));
      if (!after.hooks[event].length) delete after.hooks[event];
    }
  }
  if (!remove) {
    for (const [event, group] of Object.entries(hookEntries(agent, cmd))) {
      after.hooks[event] = [...(after.hooks[event] || []), group];
    }
  }
  if (!Object.keys(after.hooks).length) delete after.hooks;
  const afterText = JSON.stringify(after, null, indentOf(text)) + '\n';
  const changed = !exists ? !remove : JSON.stringify(data) !== JSON.stringify(after);
  // after uninstall, a file holding nothing but {} is removed rather than left behind
  const empty = remove && Object.keys(after).length === 0;
  return { exists, before: data, after, afterText, changed, empty };
}

/** Where backups go: outside the repo, so they are never committed (settings.local.json can hold tokens). */
export function backupDir(env = process.env) {
  return join(env.RULECOP_BACKUP_DIR || join(env.HOME || homedir(), '.rulecop', 'backups'));
}

export function applyInstall(path, plan, now = new Date(), env = process.env) {
  let backup = null;
  if (plan.exists) {
    const stamp = now.toISOString().replace(/[:.]/g, '-');
    const dir = backupDir(env);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const name = resolve(path).replace(/^[A-Za-z]:/, '').replace(/[\\/]+/g, '_').replace(/^_+/, '');
    backup = join(dir, `${name}.${stamp}.${process.pid}`);
    writeFileSync(backup, readFileSync(path), { mode: 0o600 });
  }
  if (plan.empty) {
    if (existsSync(path)) unlinkSync(path);
    // and the .claude/.codex/.gemini folder, if rulecop's file was the only thing in it
    const dir = dirname(path);
    try {
      if (/^\.(claude|codex|gemini)$/.test(dir.split(/[\\/]/).pop()) && !readdirSync(dir).length) rmdirSync(dir);
    } catch {
      // leave it
    }
    return backup;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, plan.afterText);
  return backup;
}

/** Just the part of the settings rulecop adds, for showing to the user. */
export function hooksSnippet(agent, cmd) {
  const entries = hookEntries(agent, cmd);
  const hooks = {};
  for (const [k, v] of Object.entries(entries)) hooks[k] = [v];
  return JSON.stringify({ hooks }, null, 2);
}

// ---- runtime ---------------------------------------------------------------

export function readStdin() {
  return new Promise((res) => {
    if (process.stdin.isTTY) return res('');
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (data += c));
    process.stdin.on('end', () => res(data));
    process.stdin.on('error', () => res(data));
  });
}

/** Extract { command, paths: [{ path, op }] } from a PreToolUse/BeforeTool payload for any supported agent. */
export function toolCallTargets(input) {
  const name = input.tool_name || '';
  const ti = input.tool_input || {};
  const out = { command: null, paths: [] };
  if (['Bash', 'PowerShell', 'run_shell_command', 'shell', 'exec_command'].includes(name)) {
    if (typeof ti.command === 'string') out.command = ti.command;
    else if (Array.isArray(ti.command)) out.command = shellJoin(ti.command); // argv: quote each word
    else if (typeof ti.cmd === 'string') out.command = ti.cmd;
    else if (Array.isArray(ti.cmd)) out.command = shellJoin(ti.cmd);
    // PowerShell escapes with a backtick (`--force is --force); the parser reads POSIX shell, so drop them
    if (name === 'PowerShell' && out.command) out.command = out.command.replace(/`\r?\n/g, ' ').replace(/`(.)/g, '$1');
  } else if (name === 'apply_patch') {
    out.paths = parseApplyPatch(ti.command || ti.input || ti.patch || '').map((f) => ({ path: f.path, op: f.op }));
  } else if (['Edit', 'Write', 'NotebookEdit', 'MultiEdit', 'write_file', 'replace'].includes(name)) {
    const p = ti.file_path || ti.notebook_path || ti.path;
    if (p) out.paths.push({ path: p, op: null });
  }
  return out;
}

// The real path of p, following symlinks; for a file that doesn't exist yet, its nearest existing folder's.
export function realPath(p) {
  const tail = [];
  let cur = resolve(p);
  for (let i = 0; i < 4096; i++) {
    try {
      return join(realpathSync.native(cur), ...tail.reverse());
    } catch {
      const up = dirname(cur);
      if (up === cur) return resolve(p);
      tail.push(basename(cur));
      cur = up;
    }
  }
  return resolve(p);
}

/**
 * realPath with a cache, for many paths at once (an rm with thousands of targets): each folder is
 * resolved once, and a path is only looked at again if it is itself a symlink (one lstat). Same
 * result as realPath: symlinks followed, the missing tail of a path kept as written.
 */
export function realPathCached() {
  const memo = new Map();
  const real = (p) => {
    const abs = resolve(p);
    const hit = memo.get(abs);
    if (hit !== undefined) return hit;
    const up = dirname(abs);
    let out;
    if (up === abs) out = realPath(abs);
    else {
      const here = join(real(up), basename(abs));
      let link = false;
      try {
        const st = lstatSync(here, { throwIfNoEntry: false });
        link = !!st && st.isSymbolicLink();
      } catch {
        link = false; // ENOTDIR and the like: nothing there to follow
      }
      out = link ? realPath(here) : here;
    }
    memo.set(abs, out);
    return out;
  };
  return real;
}

/** Total time the PreToolUse hook spends on regexes: under Claude Code's and Codex's hook timeout (30 s, set by hook install). */
export const PRE_TOOL_BUDGET_MS = 10000;
/**
 * Hard limits on reading a tool call in the PreToolUse hook, so a huge one can't run the hook into
 * the agent's 30 s timeout (which would let the call through). Past either one the call is denied
 * with a short note: a command longer than MAX_COMMAND_CHARS isn't read at all, and all the checks
 * together (the command's, and the paths an edit or a patch changes) stop after PRE_TOOL_LIMIT_MS
 * (wall clock).
 */
export const MAX_COMMAND_CHARS = 2 * 1000 * 1000;
export const PRE_TOOL_LIMIT_MS = 15000;

/**
 * Why the hook should deny this tool call, or null. A confirmed forbid_command rule whose regex
 * ran out of time fails closed: the call is denied and the reason says the rule couldn't be checked.
 * Paths are compared as written and after resolving symlinks (an edit through a symlinked project
 * folder, or through a link into a protected folder, is still an edit to that folder).
 */
export function preToolDecision(config, input, root, { onSlow, onLimit, deadline = Date.now() + PRE_TOOL_BUDGET_MS, limitMs = PRE_TOOL_LIMIT_MS, maxChars = MAX_COMMAND_CHARS } = {}) {
  const hits = [];
  const slow = [];
  const note = (r) => {
    slow.push(r);
    if (onSlow) onSlow(r);
  };
  const cwd = input.cwd ? resolve(input.cwd) : root;
  let complex = false;
  let limit = null;
  let reading = 'the tool call';
  // everything that grows with the size of the call (parsing a patch, the command checks, each
  // changed path) runs inside one wall-clock limit. The vm timeout can't stop a git call that is
  // running (spawnSync), so each git call is also given only the time left before the limit.
  const limitAt = Date.now() + limitMs;
  let cut = false;
  const run = runWithin(() => {
    const { command, paths } = toolCallTargets(input);
    const out = { rules: [], complex: false, paths: [] };
    const checksCommands = !!command && config.rules.some((r) => enforcedByHooks(r) && r.check.type === 'forbid_command');
    if (checksCommands && command.length > maxChars) {
      out.tooLong = `the command is too long for it to check (${command.length.toLocaleString('en-US')} characters; the limit is ${maxChars.toLocaleString('en-US')})`;
      return out;
    }
    if (checksCommands) {
      reading = 'the command';
      let hooks;
      // a lookup cut short by the limit has no answer, which would read as "not a repo": the call
      // is denied for the time limit instead (cut)
      const hooksFolder = () => {
        if (hooks !== undefined) return hooks;
        const left = Math.min(5000, limitAt - Date.now());
        if (left <= 0) {
          cut = true;
          return (hooks = null);
        }
        const t0 = Date.now();
        hooks = gitHooksFolder(cwd, [], left);
        if (!hooks && left < 5000 && Date.now() - t0 >= left) cut = true;
        return hooks;
      };
      const ctx = { onSlow: note, deadline, root, cwd, realpath: realPathCached(), exists: existsSync, hooksFolder, hooksFolderAt: hooksFolderLookup({ until: limitAt }) };
      out.rules = commandViolations(config, command, ctx);
      out.complex = !!(out.rules.length && tooComplex(command));
    }
    if (paths.length) {
      reading = command ? 'the tool call' : 'the files it changes';
      const realRoot = realPath(root);
      for (const p of paths) {
        const abs = isAbsolute(p.path) ? p.path : resolve(input.cwd || root, p.path);
        const rel = toRepoPath(abs, root);
        const realRel = toRepoPath(realPath(abs), realRoot);
        const isNew = p.op ? p.op === 'add' && !existsSync(abs) : !existsSync(abs);
        const shown = realRel !== rel && !isAbsolute(realRel) ? `${rel} -> ${realRel}` : rel;
        for (const r of pathViolations(config, [rel, realRel], { isNew })) out.paths.push(`${r.id}: "${r.text}"${r.source ? ` (${r.source})` : ''} [${shown}]`);
      }
    }
    return out;
  }, limitMs);
  if (run.timedOut || cut) limit = `checking ${reading} took more than ${Math.max(1, Math.round(limitMs / 1000))} second${Math.round(limitMs / 1000) > 1 ? 's' : ''}`;
  else if (run.value.tooLong) limit = run.value.tooLong;
  else {
    for (const r of run.value.rules) hits.push(`${r.id}: "${r.text}"${r.source ? ` (${r.source})` : ''}`);
    complex = run.value.complex;
    hits.push(...run.value.paths);
  }
  if (limit && onLimit) onLimit(limit);
  if (!hits.length && !slow.length && !limit) return null;
  const parts = [];
  if (limit) parts.push(`rulecop blocked this because ${limit}, so it can't tell whether it breaks the project's rules. ${reading === 'the files it changes' ? 'Split the change into smaller ones.' : 'Split it into smaller commands.'}`);
  if (complex) parts.push(`rulecop blocked this because the command is nested too deeply for it to read in full (more than 24 levels of $( ), sh -c or eval, or more than 32 stacked wrappers like sudo), so it can't tell whether it breaks these rules:\n- ${hits.join('\n- ')}\nSplit it into simpler commands.`);
  else if (hits.length) parts.push(`rulecop blocked this: it breaks ${hits.length === 1 ? 'a project rule' : 'project rules'}.\n- ${hits.join('\n- ')}`);
  if (slow.length) {
    parts.push(
      `rulecop blocked this because it couldn't finish checking it: the pattern of confirmed rule${slow.length === 1 ? '' : 's'} ${slow.map((r) => r.id).join(', ')} took too long on this command, so the rule${slow.length === 1 ? ' was' : 's were'} skipped and the command blocked to be safe.` +
        ` Split the command into smaller ones, or simplify the pattern in .rulecop.yml.`,
    );
  }
  return `${parts.join('\n')}\nFind another way that follows the rule${hits.length + slow.length === 1 ? '' : 's'}, or ask the user.`;
}

/** systemMessage: a warning for the user (Claude Code, Codex and Gemini CLI all show it). */
export function preToolOutput(agent, reason, systemMessage) {
  const extra = systemMessage ? { systemMessage } : {};
  if (!reason) return agent === 'gemini' ? { decision: 'allow', ...extra } : extra;
  if (agent === 'gemini') return { decision: 'deny', reason, ...extra };
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason }, ...extra };
}

/**
 * The folder whose .rulecop.yml applies to a hook call: the agent's project folder
 * (CLAUDE_PROJECT_DIR, GEMINI_PROJECT_DIR) if it has one, else the nearest folder at or above the
 * shell's cwd that has one. So a shell inside a nested repo (a submodule, a vendored repo) still
 * gets the outer project's rules.
 */
export function hookConfigRoot(cwd, env = process.env, configName = '.rulecop.yml') {
  for (const d of [env.CLAUDE_PROJECT_DIR, env.GEMINI_PROJECT_DIR]) {
    if (d && existsSync(join(d, configName))) return resolve(d);
  }
  let d = resolve(cwd || process.cwd());
  for (let i = 0; i < 4096; i++) {
    if (existsSync(join(d, configName))) return d;
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
  return null;
}

export function stopOutput(agent, { block, reason, warning }) {
  if (block) return agent === 'gemini' ? { decision: 'deny', reason } : { decision: 'block', reason };
  if (warning) return { systemMessage: warning };
  return {};
}
