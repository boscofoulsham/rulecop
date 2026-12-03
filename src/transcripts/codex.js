// Codex CLI rollout reader. BEST EFFORT: OpenAI does not document this format and says the
// transcript "isn't a stable interface for hooks and may change over time"
// (https://developers.openai.com/codex/hooks, "Common input fields").
//
// What we rely on, from third-party write-ups of real files:
//   - location ~/.codex/sessions/YYYY/MM/DD/rollout-<timestamp>-<uuid>.jsonl ($CODEX_HOME moves ~/.codex)
//     https://lin-guanguo.github.io/llm-memory-research/agent-cli/codex-session-files/
//   - each line is { timestamp, type, payload }; type is session_meta | response_item | event_msg | turn_context | ...
//     https://lin-guanguo.github.io/llm-memory-research/agent-cli/codex-session-file-schema/
//     https://docs.rs/crate/toolpath-codex/0.5.0/source/src/types.rs
//   - response_item payloads: function_call { name, arguments (JSON string), call_id },
//     function_call_output { call_id, output }, custom_tool_call { name: "apply_patch", input (patch text) }
//   - shell tool names seen across versions: "shell" (args.command is an argv array, e.g.
//     ["bash","-lc","..."], Codex 0.39 https://gist.github.com/simonw/9745deeb0a318a0fc1cf9beb89fbec8a),
//     "shell_command" (args.command string), "exec_command" (args.cmd string, Codex 0.130
//     https://dev.to/milkoor/reverse-engineering-codex-cli-rollout-traces-3b9b)

import { readFileSync, readdirSync, statSync, existsSync, openSync, readSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { shellJoin } from '../shell.js';

export function codexHome(env = process.env) {
  return env.CODEX_HOME || join(env.HOME || homedir(), '.codex');
}

function firstLine(path) {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(64 * 1024);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString('utf8').split('\n')[0];
  } finally {
    closeSync(fd);
  }
}

function sortedDirs(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => /^\d+$/.test(n))
    .sort()
    .reverse();
}

/** Newest rollout whose session_meta.cwd is one of `cwds` (or inside one). Scans at most `limit` files. */
export function findLatestCodexRollout(cwds, env = process.env, limit = 300) {
  const root = join(codexHome(env), 'sessions');
  const wanted = cwds.filter(Boolean);
  let scanned = 0;
  let best = null;
  for (const y of sortedDirs(root)) {
    for (const m of sortedDirs(join(root, y))) {
      for (const d of sortedDirs(join(root, y, m))) {
        const dayDir = join(root, y, m, d);
        const files = readdirSync(dayDir).filter((n) => n.startsWith('rollout-') && n.endsWith('.jsonl'));
        for (const name of files) {
          if (scanned++ > limit) return best ? best.path : null;
          const p = join(dayDir, name);
          let meta;
          try {
            meta = JSON.parse(firstLine(p));
          } catch {
            continue;
          }
          const cwd = meta && meta.payload && meta.payload.cwd;
          if (!cwd || !wanted.some((w) => cwd === w || cwd.startsWith(w + '/'))) continue;
          const st = statSync(p);
          if (!best || st.mtimeMs > best.mtimeMs) best = { path: p, mtimeMs: st.mtimeMs };
        }
        if (best) return best.path; // newest day with a match wins
      }
    }
  }
  return best ? best.path : null;
}

export function looksLikeCodex(firstObjects) {
  return firstObjects.some((o) => o && o.type && o.payload && typeof o.timestamp === 'string');
}

/** Files touched by an apply_patch body ("*** Update File: path" etc.) with their added lines. */
export function parseApplyPatch(text) {
  const files = [];
  let cur = null;
  for (const line of String(text).split('\n')) {
    const m = line.match(/^\*\*\* (Add|Update|Delete) File: (.+)$/);
    const mv = line.match(/^\*\*\* Move to: (.+)$/);
    if (m) {
      cur = { path: m[2].trim(), op: m[1].toLowerCase(), added: [] };
      files.push(cur);
    } else if (mv && cur) {
      files.push({ path: mv[1].trim(), op: 'add', added: cur.added });
    } else if (cur && line.startsWith('+') && !line.startsWith('+++')) {
      cur.added.push(line.slice(1));
    }
  }
  return files;
}

function commandFromArgs(name, args) {
  if (!args || typeof args !== 'object') return null;
  let c = args.command ?? args.cmd;
  if (Array.isArray(c)) {
    // ["bash", "-lc", script, ...]: the script is what runs (later words are $0, $1, ...)
    if (c.length >= 3 && /(^|\/)(ba|z)?sh$/.test(c[0]) && /^-l?c$/.test(c[1])) return String(c[2]);
    return shellJoin(c);
  }
  return typeof c === 'string' ? c : null;
}

function exitStatus(output) {
  if (output == null) return null;
  let text = typeof output === 'string' ? output : JSON.stringify(output);
  try {
    const parsed = JSON.parse(text);
    if (parsed && parsed.metadata && typeof parsed.metadata.exit_code === 'number') return parsed.metadata.exit_code;
    if (parsed && typeof parsed.output === 'string') text = parsed.output;
  } catch {
    // plain text output
  }
  const m = text.match(/(?:Exit code|exit_code|Process exited with code)[:\s]+(\d+)/i);
  return m ? Number(m[1]) : null;
}

export function parseCodexRollout(path) {
  const objects = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      objects.push(JSON.parse(line));
    } catch {
      // ignore partial lines
    }
  }
  return eventsFromCodexObjects(objects);
}

export function eventsFromCodexObjects(objects) {
  const events = [];
  const outputs = new Map();
  let cwd = null;
  let seq = 0;
  for (const o of objects) {
    const p = o && o.payload;
    if (!p) continue;
    if (o.type === 'session_meta' && p.cwd && !cwd) cwd = p.cwd;
    if (o.type !== 'response_item') continue;
    const base = { ts: o.timestamp || null, id: p.call_id || p.id || `codex-${seq}`, seq: seq++ };
    if (p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
      const text = (p.content || []).map((c) => c.text || '').join('\n');
      if (text.trim()) events.push({ ...base, kind: 'message', role: p.role, text });
    } else if (p.type === 'function_call') {
      let args = null;
      try {
        args = JSON.parse(p.arguments || '{}');
      } catch {
        args = null;
      }
      const cmd = commandFromArgs(p.name, args);
      if (cmd && /^\s*apply_patch\b/.test(cmd)) {
        for (const f of parseApplyPatch(cmd)) events.push({ ...base, kind: 'edit', tool: 'apply_patch', path: f.path, newText: f.added.join('\n'), addedOnly: true });
      } else if (cmd) {
        events.push({ ...base, kind: 'command', tool: p.name, command: cmd });
      }
    } else if (p.type === 'local_shell_call' && p.action && p.action.command) {
      const cmd = commandFromArgs('local_shell', { command: p.action.command });
      if (cmd) events.push({ ...base, kind: 'command', tool: 'local_shell', command: cmd });
    } else if (p.type === 'custom_tool_call' && p.name === 'apply_patch') {
      for (const f of parseApplyPatch(p.input || '')) events.push({ ...base, kind: 'edit', tool: 'apply_patch', path: f.path, newText: f.added.join('\n'), addedOnly: true });
    } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
      outputs.set(p.call_id, p.output);
    }
  }
  for (const ev of events) {
    if (ev.kind === 'message') continue;
    if (!outputs.has(ev.id)) {
      ev.result = null;
      continue;
    }
    const out = outputs.get(ev.id);
    const code = exitStatus(out);
    const text = typeof out === 'string' ? out : JSON.stringify(out);
    ev.result = { isError: code === null ? false : code !== 0, exitCode: code, text };
  }
  return { agent: 'codex', cwd, events };
}
