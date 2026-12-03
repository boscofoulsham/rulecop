// Claude Code session transcript reader.
//
// Location (official docs, https://code.claude.com/docs/en/claude-directory, "Application data"):
//   ~/.claude/projects/<project>/<session>.jsonl          main transcript
//   ~/.claude/projects/<project>/<session>/subagents/     subagent transcripts, same format
// <project> is the working directory with every character other than letters and digits
// replaced by "-" (same page, "Session scratchpad directory"). CLAUDE_CONFIG_DIR moves ~/.claude.
// Hooks receive the path directly as `transcript_path` (https://code.claude.com/docs/en/hooks).
//
// Line shape: one JSON object per line. Anthropic does not publish a schema for these lines,
// so the fields used here are the ones observed in real files and described in
// https://frederick-douglas-pearce.github.io/blog/2026/reading-a-claude-code-session-line-by-line/
// (Claude Code v2.1.150) and https://meksys-dev.github.io/mekara/docs/dependencies/claude-cli/jsonl-schema:
//   { type: "assistant", timestamp, message: { content: [{ type: "tool_use", id, name, input }] } }
//   { type: "user", timestamp, message: { content: [{ type: "tool_result", tool_use_id, content, is_error }] } }
// Tool input fields (file_path, content, old_string, new_string, command) are documented in the
// hooks reference for PreToolUse, which receives the same tool_input object.

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { homedir } from 'node:os';

export function claudeConfigDir(env = process.env) {
  return env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude');
}

export function encodeProjectDir(cwd) {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

/** Newest top-level *.jsonl for any of the given working directories, or null. */
export function findLatestClaudeTranscript(cwds, env = process.env) {
  const base = join(claudeConfigDir(env), 'projects');
  let best = null;
  for (const cwd of new Set(cwds.filter(Boolean))) {
    const dir = join(base, encodeProjectDir(cwd));
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.jsonl')) continue;
      const p = join(dir, name);
      const st = statSync(p);
      if (!st.isFile()) continue;
      if (!best || st.mtimeMs > best.mtimeMs) best = { path: p, mtimeMs: st.mtimeMs };
    }
  }
  return best ? best.path : null;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((c) => (typeof c === 'string' ? c : c && c.text ? c.text : '')).join('\n');
  }
  return '';
}

export function looksLikeClaude(firstObjects) {
  return firstObjects.some(
    (o) => o && (o.sessionId || o.parentUuid !== undefined || o.type === 'file-history-snapshot' || o.type === 'summary'),
  );
}

function parseLines(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // partial line at the end of a file that is still being written; skip it
    }
  }
  return out;
}

const COMMAND_TOOLS = new Set(['Bash', 'PowerShell']);

/**
 * Normalise a Claude Code transcript into ordered events.
 * Event: { kind: 'command'|'edit', tool, command?, path?, oldText?, newText?, ts, id, result? }
 * oldText is set for Edit/MultiEdit (old_string), so only the lines the agent changed count as added.
 */
export function parseClaudeTranscript(path) {
  const objects = parseLines(readFileSync(path, 'utf8'));
  // Subagent transcripts live next to the main one: <dir>/<session>/subagents/*.jsonl
  const subDir = join(dirname(path), basename(path, '.jsonl'), 'subagents');
  if (existsSync(subDir)) {
    for (const name of readdirSync(subDir)) {
      if (name.endsWith('.jsonl')) objects.push(...parseLines(readFileSync(join(subDir, name), 'utf8')));
    }
  }
  return eventsFromClaudeObjects(objects);
}

export function eventsFromClaudeObjects(objects) {
  const events = [];
  const byId = new Map();
  const results = new Map();
  let seq = 0;
  let cwd = null;
  for (const o of objects) {
    if (!o || typeof o !== 'object') continue;
    if (o.cwd && !cwd) cwd = o.cwd;
    const content = o.message && Array.isArray(o.message.content) ? o.message.content : [];
    if ((o.type === 'user' || o.type === 'assistant') && !o.isMeta) {
      const text = typeof (o.message && o.message.content) === 'string' ? o.message.content : content.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n');
      if (text && text.trim()) events.push({ kind: 'message', role: o.type, text, ts: o.timestamp || null, id: o.uuid || `m${seq}`, seq: seq++ });
    }
    if (o.type === 'assistant') {
      for (const block of content) {
        if (!block || block.type !== 'tool_use' || byId.has(block.id)) continue;
        const input = block.input || {};
        const base = { tool: block.name, ts: o.timestamp || null, id: block.id, seq: seq++, cwd: o.cwd || null };
        let ev = null;
        if (COMMAND_TOOLS.has(block.name) && typeof input.command === 'string') {
          ev = { ...base, kind: 'command', command: input.command };
        } else if (block.name === 'Edit' && input.file_path) {
          ev = { ...base, kind: 'edit', path: input.file_path, oldText: input.old_string ?? '', newText: input.new_string ?? '' };
        } else if (block.name === 'MultiEdit' && input.file_path) {
          // older Claude Code versions
          ev = { ...base, kind: 'edit', path: input.file_path, oldText: (input.edits || []).map((e) => e.old_string || '').join('\n'), newText: (input.edits || []).map((e) => e.new_string || '').join('\n') };
        } else if (block.name === 'Write' && input.file_path) {
          ev = { ...base, kind: 'edit', path: input.file_path, newText: input.content ?? '' };
        } else if (block.name === 'NotebookEdit' && (input.notebook_path || input.file_path)) {
          ev = { ...base, kind: 'edit', path: input.notebook_path || input.file_path, newText: input.new_source ?? '' };
        }
        if (ev) {
          events.push(ev);
          byId.set(block.id, ev);
        }
      }
    } else if (o.type === 'user') {
      for (const block of content) {
        if (block && block.type === 'tool_result' && block.tool_use_id) {
          results.set(block.tool_use_id, { isError: block.is_error === true, text: textOf(block.content) });
        }
      }
    }
  }
  for (const ev of events) if (ev.kind !== 'message') ev.result = results.get(ev.id) || null;
  events.sort((a, b) => {
    if (a.ts && b.ts && a.ts !== b.ts) return a.ts < b.ts ? -1 : 1;
    return a.seq - b.seq;
  });
  return { agent: 'claude', cwd, events };
}
