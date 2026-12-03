// Opt-in LLM backends. Nothing here runs unless the user passes --llm.
//
// Backends, tried in this order when --llm-backend is "auto":
//   cmd        RULECOP_LLM_CMD: any shell command that reads the prompt on stdin and prints JSON
//   claude     Claude Code headless (https://code.claude.com/docs/en/headless, /en/cli-reference):
//              claude -p <instruction> --output-format json --json-schema <schema> --tools "" --no-session-persistence
//              data on stdin; the answer is in .structured_output (fallback: JSON in .result)
//              --strict-mcp-config with no --mcp-config: none of the user's MCP servers load, so text in a
//              session excerpt can't reach them (https://code.claude.com/docs/en/cli-reference)
//   codex      Codex non-interactive (https://developers.openai.com/codex/noninteractive):
//              codex exec --ephemeral --sandbox read-only --skip-git-repo-check --output-schema <f> -o <f> <instruction>
//              data on stdin ("prompt-plus-stdin"); the final message is written to the -o file
//   anthropic  ANTHROPIC_API_KEY, POST https://api.anthropic.com/v1/messages with output_config.format json_schema
//              (https://docs.claude.com/en/api/messages); model RULECOP_MODEL or claude-haiku-5-5
//   openai     OPENAI_API_KEY, POST https://api.openai.com/v1/responses with text.format json_schema
//              (https://developers.openai.com/api/docs/guides/structured-outputs); model RULECOP_MODEL or gpt-6-luna
// CLI backends run in a temp directory with RULECOP_DISABLE_HOOKS=1 so rulecop's own hooks
// don't fire inside the nested session.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';

export const BACKENDS = ['auto', 'cmd', 'claude', 'codex', 'anthropic', 'openai'];

/** Errors a user can act on (no backend, backend failed); printed without a stack trace. */
export class LlmError extends Error {}

export function onPath(bin, env = process.env) {
  for (const dir of (env.PATH || '').split(delimiter)) {
    if (dir && existsSync(join(dir, bin))) return join(dir, bin);
  }
  return null;
}

export function pickBackend(requested = 'auto', env = process.env) {
  if (requested && requested !== 'auto') {
    if (!BACKENDS.includes(requested)) throw new LlmError(`--llm-backend must be one of ${BACKENDS.join(', ')}`);
    const need = { cmd: env.RULECOP_LLM_CMD ? null : 'RULECOP_LLM_CMD to be set', claude: onPath('claude', env) ? null : 'the claude CLI on PATH', codex: onPath('codex', env) ? null : 'the codex CLI on PATH', anthropic: env.ANTHROPIC_API_KEY ? null : 'ANTHROPIC_API_KEY to be set', openai: env.OPENAI_API_KEY ? null : 'OPENAI_API_KEY to be set' }[requested];
    if (need) throw new LlmError(`--llm-backend ${requested} needs ${need}`);
    return requested;
  }
  if (env.RULECOP_LLM_CMD) return 'cmd';
  if (onPath('claude', env)) return 'claude';
  if (onPath('codex', env)) return 'codex';
  if (env.ANTHROPIC_API_KEY) return 'anthropic';
  if (env.OPENAI_API_KEY) return 'openai';
  throw new LlmError('--llm needs one of: the claude or codex CLI on PATH, ANTHROPIC_API_KEY, OPENAI_API_KEY, or RULECOP_LLM_CMD');
}

export function describeBackend(backend, env = process.env) {
  if (backend === 'cmd') return `RULECOP_LLM_CMD (${env.RULECOP_LLM_CMD})`;
  if (backend === 'claude') return 'Claude Code (claude -p)';
  if (backend === 'codex') return 'Codex (codex exec)';
  if (backend === 'anthropic') return `Anthropic API (${env.RULECOP_MODEL || 'claude-haiku-5-5'})`;
  return `OpenAI API (${env.RULECOP_MODEL || 'gpt-6-luna'})`;
}

function parseJsonLoose(text) {
  if (text == null) return null;
  if (typeof text === 'object') return text;
  const t = String(text).trim();
  try {
    return JSON.parse(t);
  } catch {
    const m = t.match(/```(?:json)?\s*([\s\S]*?)```/) || t.match(/(\{[\s\S]*\})/);
    if (m) {
      try {
        return JSON.parse(m[1]);
      } catch {
        return null;
      }
    }
    return null;
  }
}

function run(cmd, args, input, env, opts = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'rulecop-llm-'));
  try {
    const r = spawnSync(cmd, args, {
      cwd,
      input,
      encoding: 'utf8',
      env: { ...env, RULECOP_DISABLE_HOOKS: '1' },
      timeout: opts.timeout || 300000,
      maxBuffer: 32 * 1024 * 1024,
      shell: opts.shell || false,
    });
    if (r.error) throw new LlmError(`${cmd}: ${r.error.message}`);
    if (r.status !== 0) throw new LlmError(`${cmd} exited ${r.status}: ${(r.stderr || r.stdout || '').trim().slice(0, 400)}`);
    return { stdout: r.stdout, cwd };
  } finally {
    if (!opts.keep) rmSync(cwd, { recursive: true, force: true });
  }
}

async function safeFetch(url, init) {
  try {
    return await fetch(url, init);
  } catch (err) {
    throw new LlmError(`could not reach ${new URL(url).host}: ${err.cause ? err.cause.message || err.cause.code : err.message}`);
  }
}

/** Ask the backend for JSON matching `schema`. `instruction` is short; `data` can be long. */
export async function llmJson({ backend, instruction, data, schema, env = process.env }) {
  if (backend === 'cmd') {
    const { stdout } = run(env.RULECOP_LLM_CMD, [], `${instruction}\n\nReply with JSON matching this schema:\n${JSON.stringify(schema)}\n\n${data}`, env, { shell: true });
    return parseJsonLoose(stdout);
  }
  if (backend === 'claude') {
    const bin = onPath('claude', env) || 'claude';
    const { stdout } = run(bin, ['-p', instruction, '--output-format', 'json', '--json-schema', JSON.stringify(schema), '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--max-turns', '4'], data, env);
    const out = parseJsonLoose(stdout);
    if (!out) return null;
    return out.structured_output || parseJsonLoose(out.result);
  }
  if (backend === 'codex') {
    const bin = onPath('codex', env) || 'codex';
    const dir = mkdtempSync(join(tmpdir(), 'rulecop-codex-'));
    try {
      writeFileSync(join(dir, 'schema.json'), JSON.stringify(schema));
      run(bin, ['exec', '--ephemeral', '--sandbox', 'read-only', '--skip-git-repo-check', '--output-schema', join(dir, 'schema.json'), '-o', join(dir, 'out.json'), instruction], data, env);
      return existsSync(join(dir, 'out.json')) ? parseJsonLoose(readFileSync(join(dir, 'out.json'), 'utf8')) : null;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  if (backend === 'anthropic') {
    const res = await safeFetch(env.RULECOP_ANTHROPIC_URL || 'https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-version': env.RULECOP_ANTHROPIC_VERSION || '2026-10-21',
        authorization: `Bearer ${env.ANTHROPIC_API_KEY}`,
      },
      body: JSON.stringify({
        model: env.RULECOP_MODEL || 'claude-haiku-5-5',
        max_tokens: 8192,
        messages: [{ role: 'user', content: `${instruction}\n\n${data}` }],
        output_config: { format: { type: 'json_schema', schema } },
      }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new LlmError(`Anthropic API ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
    const text = (body.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
    return parseJsonLoose(text);
  }
  if (backend === 'openai') {
    const res = await safeFetch(env.RULECOP_OPENAI_URL || 'https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${env.OPENAI_API_KEY}` },
      body: JSON.stringify({
        model: env.RULECOP_MODEL || 'gpt-6-luna',
        input: [{ role: 'user', content: `${instruction}\n\n${data}` }],
        text: { format: { type: 'json_schema', name: 'rulecop', strict: true, schema } },
      }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new LlmError(`OpenAI API ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
    const text = (body.output || [])
      .flatMap((o) => o.content || [])
      .filter((c) => c.type === 'output_text')
      .map((c) => c.text)
      .join('');
    return parseJsonLoose(text);
  }
  throw new Error(`unknown backend ${backend}`);
}

// ---- init --llm: proposals for rules the heuristics left manual -------------------

const PROPOSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['rules'],
  properties: {
    rules: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['index', 'kind', 'check_json', 'reason', 'not_checked'],
        properties: {
          index: { type: 'integer' },
          kind: { type: 'string', enum: ['check', 'judge', 'manual'] },
          check_json: { type: ['string', 'null'] },
          reason: { type: 'string' },
          not_checked: { type: ['string', 'null'] },
        },
      },
    },
  },
};

export const PROPOSE_INSTRUCTION = `You turn rules from a coding agent's instruction file (CLAUDE.md / AGENTS.md / GEMINI.md) into checks for rulecop.
rulecop can see: the git diff (added lines, changed paths), the agent's session transcript (shell commands with exit status, file edits, messages), and commit messages.
For each numbered rule on stdin, answer with one entry:
- kind "check" when a mechanical check decides it with no judgement. check_json is a JSON object, one of:
  {"type":"forbid_pattern","pattern":"<JS regex>","paths":["<glob>"],"exclude":["<glob>"]}       added lines must not match
  {"type":"require_pattern","pattern":"<regex>","paths":["<glob>"],"only_new_files":true}       changed files must contain
  {"type":"forbid_command","pattern":"<regex>"}                                                 no shell command may match
  {"type":"require_command","pattern":"<regex>","label":"<cmd>","must_succeed":true,"when_changed":["<glob>"],"before_first_edit":false}  must run after the last edit
  {"type":"protect_path","paths":["<glob>"],"only_new_files":false}                             these paths must not change
  {"type":"require_companion","when":["<glob>"],"when_exclude":["<glob>"],"with":["<glob>"]}   if 'when' files change, a 'with' file must change too
  {"type":"max_file_lines","max":500,"paths":["<glob>"]}
  {"type":"commit_message","scope":"subject","require":"<regex>"} or {"type":"commit_message","forbid":"<regex>","flags":"i"}
  Add "level":"warn" for soft rules ("prefer", "try to", "unless asked"). Regexes must not match legitimate code.
  not_checked: the parts of the rule the check does not cover, in a few words ("adding dependencies to package.json"), or null only when the check covers the whole rule.
- kind "judge" when a reader of the transcript and diff could decide it but a regex can't (style, explanations, process). reason: the question to ask, phrased as a yes/no question about this session.
- kind "manual" when nothing in the transcript, diff or commits shows whether it was followed (e.g. PR descriptions, CI settings, how humans review). reason: why.
Never invent paths or commands that the rule doesn't name or clearly imply.`;

export async function proposeChecks(rules, { backend, env = process.env, batch = 40, validate }) {
  const out = new Map();
  for (let i = 0; i < rules.length; i += batch) {
    const chunk = rules.slice(i, i + batch);
    const data = chunk.map((r, j) => `${i + j}. ${r.rule}`).join('\n');
    const res = await llmJson({ backend, instruction: PROPOSE_INSTRUCTION, data, schema: PROPOSE_SCHEMA, env });
    // models don't always follow the schema: ignore anything that isn't the expected shape
    const items = res && Array.isArray(res.rules) ? res.rules : [];
    for (const p of items) {
      if (!p || typeof p !== 'object' || !Number.isInteger(p.index)) continue;
      const rule = rules[p.index];
      if (!rule || out.has(p.index)) continue;
      if (p.kind === 'check') {
        let check = null;
        try {
          check = typeof p.check_json === 'string' ? JSON.parse(p.check_json) : p.check_json;
          validate(check);
          const nc = typeof p.not_checked === 'string' && p.not_checked.trim() ? p.not_checked.trim().slice(0, 300) : null;
          out.set(p.index, { kind: 'check', check, notChecked: nc });
        } catch (err) {
          out.set(p.index, { kind: 'manual', reason: `LLM proposed a check that failed validation (${String(err.message).slice(0, 120)}); add one by hand` });
        }
      } else if (p.kind === 'judge') {
        out.set(p.index, { kind: 'judge', question: String(p.reason || rule.rule).slice(0, 400) });
      } else {
        out.set(p.index, { kind: 'manual', reason: String(p.reason || 'LLM: not observable').slice(0, 300) });
      }
    }
  }
  return out;
}

// ---- check --llm: judge rules against the transcript --------------------------------

const JUDGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['results'],
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'verdict', 'reason', 'quote'],
        properties: {
          id: { type: 'string' },
          verdict: { type: 'string', enum: ['pass', 'fail', 'unclear'] },
          reason: { type: 'string' },
          quote: { type: ['string', 'null'] },
        },
      },
    },
  },
};

export const JUDGE_INSTRUCTION = `You check whether a coding agent followed project rules during one session.
stdin has the rules (id + question), then the session excerpt (messages, commands, edits) and the diff.
For each rule answer: verdict "pass" if the session followed it or it didn't apply, "fail" if it clearly broke it, "unclear" if the excerpt doesn't show enough.
For "fail", quote copies an exact span (20 to 200 characters) from the excerpt or diff that shows the problem, character for character. Otherwise quote is null.
reason: one plain sentence.`;

function norm(s) {
  return String(s).replace(/\s+/g, ' ').trim();
}

// A "fail" needs evidence: an exact span of the session or diff, long enough that it can't match
// by accident (a space or a single letter is in every session).
export const MIN_QUOTE = 20;

const RANK = { fail: 2, unclear: 1, pass: 0 };

/** Returns Map(id -> { verdict, reason, quote }). A "fail" whose quote isn't in the evidence becomes "unclear". */
export async function judgeRules(rules, evidence, { backend, env = process.env }) {
  const data = `RULES\n${rules.map((r) => `- id: ${r.id}\n  question: ${r.check.question || r.text}`).join('\n')}\n\n${evidence}`;
  const res = await llmJson({ backend, instruction: JUDGE_INSTRUCTION, data, schema: JUDGE_SCHEMA, env });
  const out = new Map();
  const hay = norm(evidence);
  const items = res && Array.isArray(res.results) ? res.results : [];
  for (const r of items) {
    if (!r || typeof r !== 'object' || !rules.some((x) => x.id === r.id)) continue;
    let verdict = ['pass', 'fail', 'unclear'].includes(r.verdict) ? r.verdict : 'unclear';
    let reason = typeof r.reason === 'string' ? r.reason : '';
    const quote = typeof r.quote === 'string' ? r.quote : null;
    if (verdict === 'fail') {
      const q = quote ? norm(quote) : '';
      if (q.length < MIN_QUOTE) {
        verdict = 'unclear';
        reason = `judge said fail but quoted ${q ? `only ${q.length} characters` : 'nothing'} (needs an exact span of at least ${MIN_QUOTE})${reason ? `: ${reason}` : ''}`;
      } else if (!hay.includes(q)) {
        verdict = 'unclear';
        reason = `judge said fail but its quote isn't in the session${reason ? `: ${reason}` : ''}`;
      }
    }
    const next = { verdict, reason: String(reason || '').slice(0, 300), quote: verdict === 'fail' ? quote : null };
    const prev = out.get(r.id);
    if (prev && prev.verdict !== next.verdict) {
      // the same rule answered twice: a later "pass" must not wipe out a "fail"
      const worst = RANK[prev.verdict] >= RANK[next.verdict] ? prev : next;
      out.set(r.id, worst.verdict === 'fail' ? worst : { verdict: 'unclear', reason: 'judge gave conflicting answers for this rule', quote: null });
      continue;
    }
    if (!prev) out.set(r.id, next);
  }
  return out;
}

/** Plain-text session excerpt + diff for the judge, capped so the tail (where the work ends) survives. */
export function buildEvidence(transcript, diff, { maxChars = 60000 } = {}) {
  const lines = [];
  if (transcript) {
    for (const ev of transcript.events) {
      const clip = (s, n = 400) => {
        const t = String(s || '').replace(/\s+/g, ' ').trim();
        return t.length > n ? `${t.slice(0, n)} …` : t;
      };
      if (ev.kind === 'message') lines.push(`[${ev.role}] ${clip(ev.text, 1500)}`);
      else if (ev.kind === 'command') lines.push(`[${ev.tool}] $ ${clip(ev.command)}${ev.result ? (ev.result.isError ? ' (failed)' : ' (ok)') : ''}`);
      else if (ev.kind === 'edit') lines.push(`[${ev.tool}] ${ev.path}: ${clip(ev.newText, 300)}`);
    }
  }
  let session = lines.join('\n');
  const diffText = diff.files
    .map((f) => `--- ${f.path} (${f.status})\n${f.added.slice(0, 200).map((a) => `+${a.line}: ${a.text}`).join('\n')}`)
    .join('\n');
  const budget = Math.max(5000, maxChars - Math.min(diffText.length, maxChars / 3));
  if (session.length > budget) session = `… (earlier session cut)\n${session.slice(-budget)}`;
  return `SESSION\n${session || '(no session transcript)'}\n\nDIFF (${diff.label})\n${diffText.slice(0, maxChars / 3) || '(no changes)'}`;
}
