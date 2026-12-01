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

import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, realpathSync } from 'node:fs';
import { join, dirname, isAbsolute, resolve, relative, delimiter } from 'node:path';
import { homedir } from 'node:os';
import { commandViolations, pathViolations, toRepoPath } from './checks.js';
import { parseApplyPatch } from './transcripts/codex.js';

export const AGENTS = ['claude', 'codex', 'gemini'];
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
    return { command: `"${PROJECT_DIR[agent]}/node_modules/.bin/rulecop"`, kind: 'local', why: `found ${relative(root, local)}` };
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

/** The hook groups rulecop adds, per agent. */
export function hookEntries(agent, cmd) {
  const h = (sub, timeout) => ({ type: 'command', command: `${cmd} hook ${sub} --agent ${agent}`, timeout });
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
  if (!text.trim()) return { exists: true, data: {} };
  try {
    return { exists: true, data: JSON.parse(text), text };
  } catch (err) {
    throw new Error(`${path} is not valid JSON (${err.message}); not touching it`);
  }
}

/** Returns { before, after, changed } without writing anything. */
export function planInstall(agent, path, cmd, { remove = false } = {}) {
  const { exists, data, text } = readJson(path);
  const after = JSON.parse(JSON.stringify(data));
  if (after.hooks && typeof after.hooks !== 'object') throw new Error(`${path}: "hooks" is not an object; not touching it`);
  after.hooks = after.hooks || {};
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
  const beforeText = exists ? text || '' : null;
  const afterText = JSON.stringify(after, null, 2) + '\n';
  const changed = beforeText === null ? !remove : JSON.stringify(data) !== JSON.stringify(after);
  return { exists, before: data, after, afterText, changed };
}

export function applyInstall(path, plan, now = new Date()) {
  let backup = null;
  if (plan.exists) {
    const stamp = now.toISOString().replace(/[:.]/g, '-');
    backup = `${path}.rulecop-backup-${stamp}`;
    copyFileSync(path, backup);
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

/** Extract { command, paths } from a PreToolUse/BeforeTool payload for any supported agent. */
export function toolCallTargets(input) {
  const name = input.tool_name || '';
  const ti = input.tool_input || {};
  const out = { command: null, paths: [] };
  if (['Bash', 'PowerShell', 'run_shell_command', 'shell', 'exec_command'].includes(name)) {
    if (typeof ti.command === 'string') out.command = ti.command;
    else if (Array.isArray(ti.command)) out.command = ti.command.join(' ');
    else if (typeof ti.cmd === 'string') out.command = ti.cmd;
  } else if (name === 'apply_patch') {
    out.paths = parseApplyPatch(ti.command || ti.input || ti.patch || '').map((f) => f.path);
  } else if (['Edit', 'Write', 'NotebookEdit', 'MultiEdit', 'write_file', 'replace'].includes(name)) {
    const p = ti.file_path || ti.notebook_path || ti.path;
    if (p) out.paths.push(p);
  }
  return out;
}

export function preToolDecision(config, input, root) {
  const { command, paths } = toolCallTargets(input);
  const hits = [];
  if (command) for (const r of commandViolations(config, command)) hits.push(`${r.id}: "${r.text}"${r.source ? ` (${r.source})` : ''}`);
  for (const p of paths) {
    const abs = isAbsolute(p) ? p : resolve(input.cwd || root, p);
    const rel = toRepoPath(abs, root);
    for (const r of pathViolations(config, rel)) hits.push(`${r.id}: "${r.text}"${r.source ? ` (${r.source})` : ''} [${rel}]`);
  }
  if (!hits.length) return null;
  return `rulecop blocked this: it breaks ${hits.length === 1 ? 'a project rule' : 'project rules'}.\n- ${hits.join('\n- ')}\nFind another way that follows the rule, or ask the user.`;
}

export function preToolOutput(agent, reason) {
  if (!reason) return agent === 'gemini' ? { decision: 'allow' } : {};
  if (agent === 'gemini') return { decision: 'deny', reason };
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
}

export function stopOutput(agent, { block, reason, warning }) {
  if (block) return agent === 'gemini' ? { decision: 'deny', reason } : { decision: 'block', reason };
  if (warning) return { systemMessage: warning };
  return {};
}
