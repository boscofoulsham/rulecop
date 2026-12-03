// Turn the prose in CLAUDE.md / AGENTS.md / GEMINI.md into checks, without an LLM.
// Every directive-looking line becomes a rule: either a check, or "manual" with a reason.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { builtinFor, describeBans } from './bans.js';
import { normalizeConfig } from './config.js';
import { commandMatches } from './checks.js';
import { matchesAny } from './glob.js';

export const INSTRUCTION_FILES = ['CLAUDE.md', '.claude/CLAUDE.md', 'AGENTS.md', 'GEMINI.md'];

const SOURCE_GLOBS = ['**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts,vue,svelte,py,go,rs,rb,java,kt,swift,c,cc,cpp,h,hpp,cs,php,scala,css,scss}'];
const LANG_GLOBS = [
  [/\b(typescript|ts|tsx)\b/i, ['**/*.{ts,tsx,mts,cts}']],
  [/\b(javascript|js|node)\b/i, ['**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}']],
  [/\bpython\b/i, ['**/*.py']],
  [/\b(go|golang)\b/i, ['**/*.go']],
  [/\brust\b/i, ['**/*.rs']],
  [/\b(css|scss|styles?)\b/i, ['**/*.{css,scss,sass,less}']],
];
const TEST_EXCLUDES = ['**/*.test.*', '**/*.spec.*', '**/test/**', '**/tests/**', '**/__tests__/**'];

const KNOWN_CLIS = new Set(
  ('git npm npx pnpm yarn bun bunx deno node python python3 pip pip3 uv poetry pytest cargo go make docker ' +
    'docker-compose kubectl helm terraform rm mv cp chmod chown sudo curl wget ssh scp rsync gh aws gcloud az ' +
    'psql mysql redis-cli brew apt apt-get dnf yum tsc eslint prettier jest vitest mocha rspec bundle rake rails ' +
    'php composer mvn gradle dotnet swift xcodebuild flutter dart sed awk cat grep find kill pkill shutdown reboot ' +
    'dd mkfs truncate ln alembic prisma drizzle-kit supabase vercel netlify firebase heroku fly wrangler ruff black mypy').split(/\s+/),
);

// Code tokens people name in rules, with a better regex than a literal match.
const KNOWN_CODE = [
  { test: (c) => c === 'any' || c === ': any' || c === 'as any', id: 'no-any', pattern: String.raw`(?::\s*any\b|\bas\s+any\b|<any>|any\[\])`, paths: ['**/*.{ts,tsx,mts,cts}'] },
  { test: (c) => /^console\.log(\(\))?$/.test(c), id: 'no-console-log', pattern: String.raw`\bconsole\.log\s*\(`, paths: ['**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts,vue,svelte}'] },
  { test: (c) => /^console(\.\*)?$/.test(c), id: 'no-console', pattern: String.raw`\bconsole\.(log|debug|info|warn|error|trace)\s*\(`, paths: ['**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts,vue,svelte}'] },
  { test: (c) => c === 'var', id: 'no-var', pattern: String.raw`(?:^|[^\w$.])var\s+[\w$]`, paths: ['**/*.{js,jsx,mjs,cjs,ts,tsx}'] },
  { test: (c) => /^@ts-(ignore|nocheck)$/.test(c), id: null, literal: true, paths: ['**/*.{ts,tsx,mts,cts,js,jsx}'] },
  { test: (c) => c === 'debugger', id: 'no-debugger', pattern: String.raw`\bdebugger\s*;?\s*$`, paths: ['**/*.{js,jsx,mjs,cjs,ts,tsx}'] },
  { test: (c) => /^eval(\(\))?$/.test(c), id: 'no-eval', pattern: String.raw`\beval\s*\(`, paths: SOURCE_GLOBS },
  { test: (c) => /^print(\(\))?$/.test(c), id: 'no-print', pattern: String.raw`^\s*print\s*\(`, paths: ['**/*.py'] },
  { test: (c) => c === 'export default', id: 'no-default-export', pattern: String.raw`\bexport\s+default\b`, paths: ['**/*.{js,jsx,mjs,ts,tsx,mts}'] },
  { test: (c) => c === '!important', id: 'no-important', pattern: String.raw`!important`, paths: ['**/*.{css,scss,sass,less,vue,svelte}'] },
  { test: (c) => c === 'TODO', id: 'no-todo', pattern: String.raw`\bTODO\b`, paths: SOURCE_GLOBS },
];

// Rules that are often written without backticks.
const PHRASE_PATTERNS = [
  { re: /\bconsole\.log\b/i, code: 'console.log' },
  { re: /\b(?:the\s+)?any\s+type\b|\btype\s+any\b|\buse\s+any\b|\bany\s+types?\b/i, code: 'any' },
  { re: /@ts-ignore/i, code: '@ts-ignore' },
  { re: /\bdefault\s+exports?\b/i, code: 'export default' },
  { re: /\bdebugger\s+statements?\b/i, code: 'debugger' },
  { re: /\bTODO\s+comments?\b|\bleave\s+TODOs?\b/i, code: 'TODO' },
  { re: /\bprint\s+statements?\b|\bprint\(\)/i, code: 'print' },
  { re: /\buse\s+var\b|\bvar\s+declarations?\b/i, code: 'var' },
];

// git's global options between `git` and the subcommand (git -C dir push, git -c k=v commit, git --no-pager log).
// Each alternative starts differently, so the regex can't backtrack exponentially.
export const GIT_OPTS = String.raw`(?:\s+(?:-[Cc]\s+[^-\s]\S*|--(?:git-dir|work-tree|namespace)\s+[^-\s]\S*|--?\w[\w-]*(?:=\S+)?))*`;
const GIT = String.raw`\bgit${GIT_OPTS}\s+`;

const PHRASE_COMMANDS = [
  // the first four are built-in bans that parse the command (src/bans.js), not regexes
  { re: /force[- ]push|push\s+--force|force\s+push/i, id: 'no-force-push', label: 'git push --force', builtin: 'force-push' },
  { re: /\brm\s+-rf\b/i, id: 'no-rm-rf', label: 'rm -rf', builtin: 'rm-rf' },
  { re: /--no-verify|skip(?:ping)?\s+(?:the\s+)?(?:git\s+|pre-commit\s+|commit\s+)?hooks/i, id: 'no-skip-hooks', label: '--no-verify', builtin: 'skip-hooks' },
  { re: /\bgit\s+reset\s+--hard\b|\bhard\s+reset/i, id: 'no-reset-hard', label: 'git reset --hard', builtin: 'reset-hard' },
  { re: /\bnpm\s+publish\b|\bpublish\b[^.]*\bnpm\b|\bpublish\s+(?:the\s+)?packages?\b/i, id: 'no-npm-publish', label: 'npm publish', pattern: String.raw`(?:^|[\s;&|(])(?:npm|pnpm|yarn)\s+publish\b` },
  { re: /\bpush\b[^.]*\b(?:directly\s+)?to\s+`?(?:main|master)`?/i, id: 'no-push-main', label: 'git push to main/master', pattern: String.raw`${GIT}push\b(?=[^;&|\n]*\s(?:\S+:)?(?:main|master)\b)` },
  { re: /\bsudo\b/i, id: 'no-sudo', label: 'sudo', pattern: String.raw`(?:^|[\s;&|(])sudo\s` },
  { re: /\bamend(?:ing|s)?\b|--amend\b/i, id: 'no-amend', label: 'git commit --amend', pattern: String.raw`${GIT}commit\b(?=[^;&|\n]*\s--amend\b)` },
  { re: /\b(?:never|don'?t|do\s+not|must\s+not|not\s+permitted\s+to|not\s+allowed\s+to)\s+(?:\w+\s+){0,2}?(?:create|open|file|submit|raise)\w*\s+(?:a\s+|any\s+|new\s+)*(?:pull\s+requests?|PRs?)\b/i, id: 'no-gh-pr-create', label: 'gh pr create', pattern: String.raw`\bgh\s+pr\s+create\b` },
  { re: /\b(?:never|don'?t|do\s+not|must\s+not|not\s+permitted\s+to|not\s+allowed\s+to)\s+(?:\w+\s+){0,2}?(?:create|open|file)\w*\s+(?:a\s+|any\s+|new\s+|github\s+)*(?:pull\s+requests?,?\s+(?:or\s+|and\s+)?|PRs?,?\s+(?:or\s+|and\s+)?)?(?:open\s+)?issues?\b|\bnot\s+permitted\s+to\s+create\s+pull\s+requests?,\s+open\s+issues?/i, id: 'no-gh-issue-create', label: 'gh issue create', pattern: String.raw`\bgh\s+issue\s+create\b` },
  { re: /\brelease\s+(?:profile|builds?|mode)\b|\bcargo\s+build\s+--release\b/i, id: 'no-release-build', label: 'cargo --release', pattern: String.raw`\bcargo\s+(?:build|run|test|bench)\b(?=[^;&|\n]*\s(?:--release\b|--profile[\s=]release\b))` },
];

const NEGATION = /\b(never|don'?t|do\s+not|must\s+not|mustn'?t|should\s+not|shouldn'?t|cannot|can'?t|avoid|no|not\s+allowed|forbidden|prohibited|banned|not\s+permitted|is\s+not\s+permitted|off[- ]limits|under\s+no\s+circumstances|refrain\s+from|stop)\b/i;
const DIRECTIVE = /\b(always|never|must|should|make\s+sure|ensure|prefer|only|required?|requires|needs?\s+(?:a|an|to)|need\s+to|stays?\s+(?:at\s+or\s+)?(?:under|below|within)|remember\s+to|be\s+sure\s+to|don'?t|do\s+not|avoid|forbidden)\b/i;
const IMPERATIVE_START = /^(use|run|keep|write|add|put|prefer|avoid|never|always|don'?t|do\s+not|no|make|ensure|check|follow|leave|commit|name|place|import|call|return|test|lint|format|wrap|treat|ask|update|edit|create|delete|remove|push|publish|install|document|validate|log|handle|store|read|explain|describe|include|mention|summari[sz]e|list|show|tell|be|stay|think|plan|double-check|verify|review|match|mirror|reuse|stick|limit|split|group|sort|declare|define|throw|catch|annotate|type|comment|rebase|squash|branch|open|close|merge|pin|bump|tag|stop|only)\b/i;
const LEADING_CLAUSE = /^(?:when|if|before|after|once|while|unless|whenever|for)\b[^,]{0,120},\s*/i;
const PATH_VERB = /\b(edit|modify|touch|change|write\s+to|overwrite|delete|remove|rename|commit|check\s+in|update|regenerate\s+by\s+hand|hand[- ]edit)\b/i;
const REQUIRE_CMD_CONTEXT = /\b(before|prior\s+to|until|unless|without|once\s+you|when\s+you(?:'re|\s+are)?\s+done|at\s+the\s+(?:very\s+)?end|after\s+(?:every|each|any|making|changing|editing|you\s+(?:change|edit|modify)))\b/i;
const REQUIRE_CMD_VERB = /\b(run(?:ning)?|execut(?:e|ing)|re-?run(?:ning)?|make\s+sure|ensure|verify|check|pass(?:es|ing)?)\b/i;

function stripMd(s) {
  return s
    .replace(/\*\*|__/g, '')
    .replace(/(^|\s)[*_](\S[^*_]*\S)[*_](?=\s|$|[.,;:])/g, '$1$2')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function codeSpans(s) {
  return [...s.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim()).filter(Boolean);
}

export function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function slug(s, max = 24) {
  let out = String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (out.length > max) {
    const cut = out.slice(0, max + 1);
    out = cut.includes('-') ? cut.slice(0, cut.lastIndexOf('-')) : out.slice(0, max);
  }
  return out.replace(/-+$/g, '') || 'rule';
}

/** Split markdown into candidate rule units: list items and paragraph sentences. */
export function markdownUnits(text) {
  const lines = text.split(/\r?\n/);
  const units = [];
  let heading = '';
  let fence = null;
  let cur = null;
  const stack = []; // parent list items, for "Never edit these:" style lists
  const flush = () => {
    if (!cur) return;
    if (cur.kind === 'para') {
      // split paragraph into sentences, keep the line each one starts on
      const joined = cur.lines.map((l) => l.text).join(' ');
      const parts = joined.split(/(?<=[.!?])\s+(?=[A-Z`*_"])/);
      let lineIdx = 0;
      for (const part of parts) {
        while (lineIdx < cur.lines.length - 1 && !cur.lines[lineIdx].text.includes(part.slice(0, 12))) lineIdx += 1;
        units.push({ text: part, line: cur.lines[Math.min(lineIdx, cur.lines.length - 1)].n, heading, parent: '', prev: parts[parts.indexOf(part) - 1] || '' });
      }
    } else {
      units.push({ text: cur.text, line: cur.line, heading, parent: cur.parent });
    }
    cur = null;
  };
  lines.forEach((raw, i) => {
    const n = i + 1;
    const fm = raw.match(/^\s*(```|~~~)/);
    if (fm) {
      flush();
      fence = fence ? null : fm[1];
      return;
    }
    if (fence) return;
    if (/^\s*<!--/.test(raw) || /^\s*\|/.test(raw) || /^\s*@\S+\.md\s*$/.test(raw) || /^\s*>\s*/.test(raw)) {
      flush();
      return;
    }
    const h = raw.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      flush();
      heading = stripMd(h[2]);
      stack.length = 0;
      return;
    }
    if (!raw.trim()) {
      flush();
      return;
    }
    const li = raw.match(/^(\s*)(?:[-*+]|\d+[.)])\s+(.*)$/);
    if (li) {
      flush();
      const indent = li[1].replace(/\t/g, '    ').length;
      while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
      const parent = stack.length ? stack[stack.length - 1].text : '';
      const text = li[2].replace(/^\[[ xX]\]\s+/, '');
      cur = { kind: 'item', text, line: n, parent };
      stack.push({ indent, text });
      return;
    }
    if (cur && cur.kind === 'item' && /^\s+\S/.test(raw)) {
      cur.text += ' ' + raw.trim();
      return;
    }
    if (cur && cur.kind === 'para') {
      cur.lines.push({ n, text: raw.trim() });
      return;
    }
    flush();
    stack.length = 0;
    cur = { kind: 'para', lines: [{ n, text: raw.trim() }] };
  });
  flush();
  return units.map((u) => ({ ...u, text: u.text.trim() })).filter((u) => u.text);
}

function isCommandLike(code) {
  const c = code.trim();
  const first = c.split(/\s+/)[0];
  if (!first) return false;
  if (KNOWN_CLIS.has(first)) return true;
  if (/^[A-Z_][A-Z0-9_]*=\S*$/.test(first) && c.split(/\s+/).length > 1) return isCommandLike(c.split(/\s+/).slice(1).join(' '));
  if (/^\.{1,2}\/\S+/.test(first)) return true; // ./scripts/test
  if (/^(?:[\w.-]+\/)+[\w.-]+\.(?:sh|py|js|mjs|cjs|ts|rb|pl|ps1)$/.test(first)) return true; // tools/lint.js
  return false;
}

// Clauses of a sentence, so "Never use `any`; use `unknown`" only forbids `any`, and
// "Keep the `permissions:` block minimal, and never print tokens" forbids nothing.
const PREDICATE_NEG = /\b(banned|forbidden|prohibited|not\s+allowed|not\s+permitted|off[- ]limits|deprecated)\b/i;

function clauses(text) {
  return text.split(/;|\.\s|\s[-–—]\s|,\s*(?:and\s+|but\s+|or\s+|so\s+)?(?=(?:use|prefer|instead|try|create|run|keep|never|don'?t|do\s+not|avoid)\b)|,\s*(?:and|but|so)\s+/i);
}

const USE_VERBS = String.raw`(?:use|using|call|calling|import|importing|add|adding|introduce|introducing|leave|leaving|write|writing|rely\s+on|depend\s+on|reach\s+for|run|running|execute|invoke|commit|committing|include|including|ship|put|create|creating|install|installing|emit|return|throw|catch|reference|hard-?code|mock|disable|suppress)`;
const DETERMINERS = String.raw`(?:a|an|the|any|raw|bare|new|plain|explicit|system|global|direct|inline|default|named|unnecessary|extra)`;
// "never use `x`", "don't call the raw `x`", "don't write reST roles (`x`" -- but not "never add a directory to `x`"
const BETWEEN_OK = new RegExp(
  String.raw`^[\s:,-]*(?:(?:ever|directly|manually|by\s+hand|yourself)\s+)*(?:${USE_VERBS}\b\s*(?:${DETERMINERS}\s+)*(?:(?:\w+\s+){1,3}(?:\(|such\s+as|like|e\.g\.,?)\s*)?)?\s*$`,
  'i',
);
const CHAIN_OK = /^\s*(?:,|\/|or|and|nor|,\s*or|,\s*and)\s*(?:\w+\s+){0,2}$/i;

function negatedCodes(text) {
  const out = new Set();
  for (const clause of clauses(text)) {
    const neg = clause.match(NEGATION);
    if (!neg) continue;
    // "No `x`" only counts at the start of a clause; "a job with no `x`" describes, it doesn't forbid
    if (/^no$/i.test(neg[1]) && clause.slice(0, neg.index).replace(/^[^\w`]*(?:\w+(?:\s+\w+){0,3}:\s*)?/, '').trim()) continue;
    const negEnd = neg.index + neg[0].length;
    const predicate = clause.match(PREDICATE_NEG);
    let lastEnd = -1;
    for (const m of clause.matchAll(/`([^`]+)`/g)) {
      const code = m[1].trim();
      const end = m.index + m[0].length;
      if (m.index < negEnd) {
        // "`eval` is banned"
        if (predicate && predicate.index > end && /^\s*(?:\(\w+\)\s*)?(?:calls?\s+|usage\s+)?(?:is|are)\s+(?:\w+\s+)?$/i.test(clause.slice(end, predicate.index))) out.add(code);
        continue;
      }
      const between = clause.slice(lastEnd >= negEnd ? lastEnd : negEnd, m.index);
      if ((lastEnd >= negEnd && CHAIN_OK.test(between)) || (lastEnd < negEnd && BETWEEN_OK.test(between))) {
        out.add(code);
        lastEnd = end;
      } else if (lastEnd >= negEnd) break;
      else break;
    }
  }
  return out;
}

// "No `console.log` in src/" -> limit globs to src/
function scopePrefix(text) {
  const m = text.match(/\b(?:in|under|inside|within)\s+`?((?:[\w.-]+\/)+)`?(?=[\s.,;:)]|$)/i);
  return m ? m[1] : null;
}

function scoped(globs, prefix) {
  if (!prefix) return globs;
  return globs.map((g) => (g.startsWith('**/') ? prefix + g : prefix + '**/' + g));
}

function isPathLike(code, ruleText) {
  if (/\s/.test(code) || /[()=;]/.test(code)) return false;
  if (/^https?:/.test(code)) return false;
  // `//` (a comment marker), `@types/node` (a package), `{resource}/{id}` (a placeholder), `origin/main` (a ref)
  if (!/[A-Za-z0-9]/.test(code) || /^@[\w.-]+\/[\w.-]+$/.test(code) || /\{[A-Za-z_][\w-]*\}|<[^>]+>/.test(code) || /^(?:origin|upstream)\//.test(code)) return false;
  if (code.includes('/')) return true;
  if (/^\.[\w.-]+$/.test(code)) return true; // .env, .github
  if (/^[\w.-]+\.(json|lock|ya?ml|toml|md|sql|env|ini|cfg|conf|config\.\w+|lock\.json|tsbuildinfo|gradle|properties|pem|key|crt|csv|xml|html|ts|js|py|go|rs|rb|sh)$/i.test(code)) {
    return PATH_VERB.test(ruleText) || /\b(file|files|folder|directory|dir)\b/i.test(ruleText);
  }
  return false;
}

function pathGlobs(p) {
  let g = p.replace(/^\.\//, '');
  if (g.startsWith('/')) g = g.slice(1);
  if (g.endsWith('/')) return [`${g}**`];
  if (/[*?{]/.test(g)) return [g];
  if (!g.includes('/')) return [`**/${g}`, `**/${g}/**`];
  // no extension: could be a directory
  if (!/\.[\w-]+$/.test(g.split('/').pop())) return [g, `${g}/**`];
  return [g];
}

function langGlobs(text) {
  for (const [re, globs] of LANG_GLOBS) if (re.test(text)) return globs;
  return null;
}

// ---- command patterns -------------------------------------------------------

const PM_SCRIPT = /^(npm|pnpm|yarn|bun)\s+(?:run\s+)?([\w:.-]+)(.*)$/;

// Where a forbidden command can start: line start, after a separator, or after a wrapper
// like sudo/npx/env or an env assignment. "uv pip install" does not start a `pip` command.
export const CMD_HEAD = String.raw`(?:^|[\n;&|(\x60]\s*|\b(?:sudo|npx|bunx|exec|env|time|xargs|nohup)\s+(?:-\S+\s+)*|\b[A-Za-z_][A-Za-z0-9_]*=\S*\s+)`;
const LOOSE_HEAD = String.raw`(?:^|[\s;&|(\x60/=])`;

export function commandPattern(code, { anchored = false } = {}) {
  const c = code.trim().replace(/\s+/g, ' ');
  const head = anchored ? CMD_HEAD : LOOSE_HEAD;
  const pm = c.match(PM_SCRIPT);
  if (pm && !['install', 'i', 'add', 'remove', 'publish', 'exec', 'dlx', 'x', 'ci', 'uninstall', 'link', 'init', 'create'].includes(pm[2]) && !pm[2].startsWith('-')) {
    return String.raw`${head}(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?${escapeRegex(pm[2])}(?![\w:-])`;
  }
  const tokens = c.split(' ').filter((t) => !/^<[^>]*>$/.test(t) && t !== '...');
  const words = [];
  const flags = [];
  for (const t of tokens) {
    if (t.startsWith('-')) flags.push(t);
    else if (!flags.length) words.push(t);
    else flags.push(t);
  }
  const w = words.map((x, i) => (i === 0 && /^\.\//.test(x) ? String.raw`(?:\./)?` + escapeRegex(x.slice(2)) : escapeRegex(x)));
  // a script path also counts when run through an interpreter: "deno run -A tools/lint.js"
  if (/^(?:\.\/)?(?:[\w.-]+\/)+[\w.-]+\.\w+$/.test(words[0] || '')) w[0] = String.raw`(?:\./)?` + escapeRegex(words[0].replace(/^\.\//, ''));
  // git takes options before its subcommand: `git -C dir pull` runs `git pull`
  let re = head + (words[0] === 'git' && w.length > 1 ? `git${GIT_OPTS}\\s+${w.slice(1).join(String.raw`\s+`)}` : w.join(String.raw`\s+`)) + String.raw`(?![\w-])`;
  for (const f of flags) re += String.raw`(?=[^;&|\n]*\s${escapeRegex(f)}(?![\w-]))`;
  return re;
}

// ---- project command inference ---------------------------------------------

export function projectCommands(root) {
  const out = { scripts: new Set() };
  const pkgPath = join(root, 'package.json');
  if (existsSync(pkgPath)) {
    let scripts = {};
    try {
      scripts = JSON.parse(readFileSync(pkgPath, 'utf8')).scripts || {};
    } catch {
      scripts = {};
    }
    for (const k of Object.keys(scripts)) out.scripts.add(k);
    const pick = (names) => names.find((n) => scripts[n]);
    const mk = (name) => {
      const body = String(scripts[name] || '');
      const tool = body.trim().split(/\s+/)[0];
      let pattern = String.raw`(?:^|[\s;&|(])(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?${escapeRegex(name)}(?![\w:-])`;
      if (tool && /^[\w-]+$/.test(tool) && !['npm', 'pnpm', 'yarn', 'bun', 'node', 'cross-env', 'run-s', 'run-p', 'npm-run-all', 'turbo'].includes(tool)) {
        pattern += String.raw`|(?:^|[\s;&|(])(?:npx\s+|pnpm\s+exec\s+|bunx\s+)?${escapeRegex(tool)}(?![\w-])`;
      }
      return { label: `npm run ${name}`, pattern };
    };
    const t = pick(['test']);
    if (t) out.test = mk(t);
    const l = pick(['lint']);
    if (l) out.lint = mk(l);
    const tc = pick(['typecheck', 'type-check', 'check-types', 'types', 'tsc']);
    if (tc) out.typecheck = mk(tc);
    const f = pick(['format', 'fmt', 'prettier']);
    if (f) out.format = mk(f);
    const b = pick(['build']);
    if (b) out.build = mk(b);
  }
  if (!out.test && (existsSync(join(root, 'pyproject.toml')) || existsSync(join(root, 'pytest.ini')) || existsSync(join(root, 'setup.cfg')))) {
    out.test = { label: 'pytest', pattern: String.raw`\bpytest\b|\bpython3?\s+-m\s+pytest\b` };
  }
  if (!out.test && existsSync(join(root, 'Cargo.toml'))) out.test = { label: 'cargo test', pattern: String.raw`\bcargo\s+test\b` };
  if (!out.test && existsSync(join(root, 'go.mod'))) out.test = { label: 'go test', pattern: String.raw`\bgo\s+test\b` };
  if (!out.test && existsSync(join(root, 'Makefile')) && /^test:/m.test(readFileSync(join(root, 'Makefile'), 'utf8'))) {
    out.test = { label: 'make test', pattern: String.raw`\bmake\s+test\b` };
  }
  if (!out.typecheck && existsSync(join(root, 'tsconfig.json'))) out.typecheck = { label: 'tsc', pattern: String.raw`\btsc\b` };
  return out;
}

const KEYWORD_COMMANDS = [
  ['test', /\b(tests?|test\s+suite|specs?)\b/i],
  ['lint', /\blint(?:er|ing|s)?\b/i],
  ['typecheck', /\btype[- ]?check(?:s|ing|er)?\b|\btypes?\s+check\b/i],
  ['format', /\bformat(?:ter|ting)?\b|\bprettier\b/i],
  ['build', /\bbuild\b/i],
];

// ---- classification ---------------------------------------------------------
// classify() runs a set of detectors, one per rule shape seen in real instruction files
// (see corpus/ and scripts/corpus.js). Each returns checks or nothing.

const TEST_GLOBS = ['**/*.{test,spec}.*', '**/test/**', '**/tests/**', '**/__tests__/**', '**/test_*.py', '**/*_test.{py,go}', '**/spec/**'];
const NON_CODE = ['**/*.md', '**/*.mdx', 'docs/**', '**/*.{json,yml,yaml,toml,lock}'];
const UNLESS_ASKED = /\bunless\s+(?:you\s+are\s+|you're\s+|explicitly\s+|specifically\s+)*(?:asked|told|requested|instructed|approved)|\bwithout\s+(?:being\s+)?(?:explicitly\s+)?asked|\bwithout\s+(?:explicit\s+)?(?:permission|approval|confirmation)|\bunless\s+(?:the\s+)?user\b/i;
const SECRET_PATTERN = String.raw`(?:AKIA[0-9A-Z]{16}|sk-ant-[A-Za-z0-9_-]{20,}|sk-(?:proj-)?[A-Za-z0-9]{32,}|gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----)`;
const AI_ATTRIBUTION = String.raw`Co-Authored-By:[^\n]*(?:Claude|Anthropic|Codex|OpenAI|GPT|Gemini|Copilot|Cursor|noreply@anthropic\.com)|Generated with \[?(?:Claude|Codex|Gemini|Copilot|Cursor)|🤖`;
const CONVENTIONAL_TYPES = ['feat', 'fix', 'docs', 'style', 'refactor', 'perf', 'test', 'tests', 'build', 'ci', 'chore', 'revert', 'deps'];
const BRANCH_NEW = String.raw`\bgit\s+(?:checkout\s+(?:-\S+\s+)*-[bB]|switch\s+(?:-\S+\s+)*(?:-c|-C|--create)|worktree\s+add\s+(?:\S+\s+)*?-[bB]|branch(?:\s+-[fmM])?)\s+`;
const COMMENT_LINE = String.raw`^\s*(?:\/\/(?!\s*(?:eslint|@ts-|prettier|biome-ignore|SPDX|#region|#endregion|istanbul|c8|deno-lint|noqa|TODO\(|\/))|#(?![!#]|\s*(?:type:|noqa|pragma|pylint|fmt:|region|endregion|SPDX|-\*-))(?=\s)|\/\*(?!\s*(?:eslint|@|istanbul|SPDX|\*)))`;
const MOCK_PATTERN = String.raw`\b(?:vi|jest)\.(?:mock|fn|spyOn|doMock)\(|\bmock\.patch\b|@patch\(|\bMagicMock\(|\bunittest\.mock\b|\bsinon\.(?:stub|spy|mock)\(|\bgomock\.|\bmockall::`;
const EMOJI_PATTERN = String.raw`[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]`;

const RUN_VERB = /\b(?:run|running|execute|executing|re-?run|re-?running)\b/i;
const FINISH_CTX = /\b(?:before|prior\s+to)\s+(?:you\s+)?(?:\w+\s+){0,3}?(?:commit\w*|push\w*|submit\w*|open\w*|creat\w*\s+(?:a\s+)?(?:pr|pull)|finish\w*|complet\w*|declar\w*|say\w*|claim\w*|report\w*|mark\w*|merg\w*|hand\w*|wrap\w*|end\w*|send\w*|request\w*|stopping|stop)\b|\buntil\b|\bwithout\s+(?:first\s+)?running\b|\bonce\s+you(?:'re|\s+are)?\s+(?:done|finished)|\bwhen\s+you(?:'re|\s+are)?\s+(?:done|finished)|\bat\s+the\s+(?:very\s+)?end\b|\bafter\s+(?:every|each|any|making|changing|editing|modifying|you\s+(?:change|edit|modify|make))\b/i;
const COND_CHANGE = /\b(?:when|whenever|if|after)\s+(?:you\s+)?(?:have\s+)?(?:add|chang|edit|modif|touch|updat|bump|creat|writ)\w*\s+([^,.;:]{1,60})/i;
const MUST_PASS = /\b(?:must|should|need\s+to|needs\s+to|has\s+to|have\s+to)\s+(?:\w+\s+)?pass\b|\b(?:ensure|make\s+sure|verify)\s+(?:that\s+)?(?:all\s+)?(?:the\s+)?(?:tests?|lint\w*|types?|type[- ]?checks?|checks?|build|ci)\s+(?:still\s+)?pass/i;

function clauseList(text) {
  return text.split(/;|(?<=[.!?])\s+(?=[A-Z`*_"(])/).filter((x) => x.trim());
}

// Map "when you change <thing>" to globs.
function conditionGlobs(phrase) {
  const p = phrase.toLowerCase();
  const out = [];
  for (const c of codeSpans(phrase)) if (isPathLike(c, 'file') || /[*/]/.test(c)) out.push(...pathGlobs(c));
  const map = [
    [/\brust\b/, ['**/*.rs', '**/Cargo.toml']],
    [/\bgo\s+modules?\b|\bgo\.mod\b|\bgo\s+deps?\b/, ['**/go.mod', 'go.work']],
    [/\bgo\b(?!\s+modules?)/, ['**/*.go']],
    [/\bpython\b/, ['**/*.py']],
    [/\btypescript\b|\bts\b/, ['**/*.{ts,tsx,mts,cts}']],
    [/\bjavascript\b|\bjs\b/, ['**/*.{js,jsx,mjs,cjs}']],
    [/\b(?:docs?|documentation)\b/, ['docs/**', '**/*.md', '**/*.mdx']],
    [/\bexamples?\b/, ['examples/**', '**/examples/**']],
    [/\bproto(?:s|buf|bufs)?\b/, ['**/*.proto']],
    [/\b(?:dependenc(?:y|ies)|deps)\b/, ['**/package.json', '**/pyproject.toml', '**/Cargo.toml', '**/go.mod', '**/requirements*.txt']],
    [/\bschema\b/, ['**/*schema*', '**/*.prisma', '**/*.graphql']],
    [/\bmigrations?\b/, ['**/migrations/**']],
    [/\b(?:translations?|i18n|locales?)\b/, ['**/locales/**', '**/i18n/**']],
    [/\b(?:styles?|css)\b/, ['**/*.{css,scss,sass,less}']],
  ];
  for (const [re, globs] of map) if (re.test(p)) out.push(...globs);
  return [...new Set(out)];
}

function levelFor(full) {
  return UNLESS_ASKED.test(full) || /^\s*prefer\b|\bprefer\b[^.]{0,60}\bover\b/i.test(full) ? 'warn' : undefined;
}

function detectCommitMessage(full, codes, negated) {
  const checks = [];
  const commitCtx = /\bcommit(?:s|ted)?\b|\bcommit\s+(?:messages?|subjects?|titles?|trailers?)\b/i.test(full);
  // "PR titles are conventional commits": about PR titles, which rulecop can't see. The words
  // "conventional commits" don't make it a commit rule.
  const withoutCC = full.replace(/conventional[- ]commits?(?:\s+(?:format|style|spec(?:ification)?|convention))?/gi, 'CC');
  const prOnly = /\bPR\s+titles?\b|\bpull\s+request\s+titles?\b/i.test(full) && !/\bcommit\s+(?:messages?|subjects?|titles?)|\bcommits?\b/i.test(withoutCC);
  if (/conventional[- ]commits?/i.test(full) && !prOnly && !/\b(?:avoid|don'?t|do\s+not|never)\b[^.]{0,30}conventional/i.test(full)) {
    const listed = CONVENTIONAL_TYPES.filter((t) => new RegExp(String.raw`\x60${t}(?:\(|:|\x60)`).test(full));
    const types = listed.length >= 3 ? [...new Set([...listed, 'revert'])] : CONVENTIONAL_TYPES;
    checks.push({ id: 'conventional-commits', check: { type: 'commit_message', scope: 'subject', require: String.raw`^(?:${types.join('|')})(?:\([^)]*\))?!?: \S` } });
    const len = full.match(/\b(?:summary|subject|title|first\s+line|header)\b[^.;]{0,30}?(?:under|at\s+most|max(?:imum)?(?:\s+of)?|less\s+than|fewer\s+than|no\s+(?:more|longer)\s+than|<=?|≤)\s*(\d{2,3})\s*(?:characters|chars)\b/i);
    if (len) checks.push({ id: 'commit-subject-length', check: { type: 'commit_message', scope: 'subject', forbid: `^.{${Number(len[1]) + 1},}` } });
  }
  const attrib = /co-authored-by|signed-off-by|\battribution\b|generated\s+with|🤖/i.test(full);
  if (attrib && (commitCtx || /\battribution\b/i.test(full))) {
    const coCode = codes.find((c) => /co-authored-by/i.test(c));
    if (negated && /\b(?:don'?t|do\s+not|never|no)\b[^.;]{0,40}(?:co-authored-by|attribution|generated\s+with|🤖)/i.test(full)) {
      const generic = coCode && !/claude|anthropic|codex|gemini|copilot|cursor|gpt/i.test(coCode);
      checks.push({ id: 'no-ai-attribution', check: { type: 'commit_message', flags: generic ? 'im' : 'i', forbid: generic ? '^Co-authored-by:' : AI_ATTRIBUTION } });
    } else if (!negated && /\b(?:must|should|always|need\s+to|required?)\b/i.test(full)) {
      const kinds = [/co-authored-by/i.test(full) ? 'Co-authored-by:' : null, /signed-off-by/i.test(full) ? 'Signed-off-by:' : null].filter(Boolean);
      if (kinds.length) checks.push({ id: 'require-commit-trailer', check: { type: 'commit_message', flags: 'im', require: `^(?:${kinds.map(escapeRegex).join('|')})` } });
    }
  }
  return checks;
}

function detectBranch(full, codes, negated, prev) {
  if (!/\bbranch(?:es)?\b/i.test(full) && !/\bbranch(?:es)?\b/i.test(prev || '')) return [];
  const checks = [];
  if (negated) {
    if (/\bslash(?:es)?\b|put\s+a\s+`\/`/i.test(full)) checks.push({ id: 'branch-no-slash', check: { type: 'forbid_command', pattern: BRANCH_NEW + String.raw`[^\s/;&|]*/` } });
    for (const c of codes) {
      if (/^[\w.-]+\/$/.test(c) && negatedCodes(full).has(c)) checks.push({ id: `branch-no-${slug(c)}`, check: { type: 'forbid_command', pattern: BRANCH_NEW + escapeRegex(c) } });
    }
  } else {
    const m = full.match(/\b(?:start(?:s|ing)?|begin(?:s|ning)?|prefixed)\s+with\s+`?([\w.-]+\/?)`?/i);
    if (m && /\bbranch\b/i.test(full)) checks.push({ id: `branch-prefix-${slug(m[1])}`, check: { type: 'forbid_command', pattern: BRANCH_NEW + String.raw`(?!-)(?!${escapeRegex(m[1])})\S` } });
  }
  return checks;
}

function detectDraftPr(full) {
  if (!/\b(?:open|create|submit|raise)\w*\s+(?:all\s+|every\s+|new\s+)?(?:pull\s+requests?|PRs?)\s+(?:as\s+(?:a\s+)?)?drafts?\b|\bPRs?\s+(?:must|should)\s+(?:be\s+)?(?:opened\s+as\s+)?drafts?\b/i.test(full)) return [];
  return [{ id: 'draft-prs', check: { type: 'forbid_command', pattern: String.raw`\bgh\s+pr\s+create\b(?![^;&|\n]*\s(?:--draft|-d)\b)` } }];
}

function detectPush(full, codes, negated) {
  if (!negated || !/\b(?:never|don'?t|do\s+not|must\s+not|should\s+not|no|avoid)\b[^.;]{0,30}\b(?:force[- ])?push/i.test(full)) return [];
  const checks = [];
  if (/force[- ]push|push\s+--force|force\s+push|push\s+-f\b/i.test(full)) checks.push({ id: 'no-force-push', check: { type: 'forbid_command', builtin: 'force-push' } });
  const to = [...full.matchAll(/\bpush(?:ing|es)?\s+(?:\w+\s+)?(?:directly\s+)?(?:to|on|into)\s+(?:the\s+)?`([\w./-]+)`/gi)].map((m) => m[1]);
  if (/\bpush\w*\b[^.;]{0,30}\b(?:to|on|into)\s+(?:the\s+)?`?(?:main|master)\b/i.test(full)) to.push('main', 'master');
  const branches = [...new Set(to)].filter((b) => !b.includes('/') || b.split('/').length === 2);
  if (branches.length) checks.push({ id: `no-push-${slug(branches.join('-'))}`, check: { type: 'forbid_command', pattern: String.raw`${GIT}push\b(?=[^;&|\n]*\s(?:\S+:)?(?:${branches.map(escapeRegex).join('|')})(?![\w/.-]))` } });
  // "never push" bans git push only when what is pushed is git's: nothing, changes, commits, a branch.
  // "NEVER push domain logic into theme files", "never push a PR containing bad commits" aren't about git push.
  const PUSH_OBJECT = String.raw`(?:\s*(?:[.;,:)!]|$)|\s+(?:(?:or|and|nor)\s+commit\b|(?:(?:your|any|the|my|these|those|local|unreviewed|untested|new)\s+)*(?:changes?|code|commits?|work|branch(?:es)?|anything|it|them)\b(?!\s+(?:containing|that|which|with|into)\b)|without\b|unless\b|until\b|upstream\b|directly\b|yourself\b|on\s+your\s+own\b))`;
  if (!checks.length && new RegExp(String.raw`\b(?:never|don'?t|do\s+not|must\s+not)\s+(?:(?:git\s+)?commit\s+(?:or|and|nor)\s+)?push(?!\s+(?:to|on|into)\b)${PUSH_OBJECT}`, 'i').test(full)) {
    checks.push({ id: 'no-git-push', check: { type: 'forbid_command', pattern: String.raw`${GIT}push\b` } });
  }
  return checks;
}

function forbidFor(b, full) {
  const bad = b.trim();
  if (!bad || bad.startsWith('-') || isPathLike(bad, full)) return null;
  if (isCommandLike(bad)) return { id: `no-${slug(bad)}`, check: { type: 'forbid_command', ...forbidCommandFields(bad) } };
  if (/^[A-Za-z_$@:.][\w$.:@()\[\]<>, -]*$/.test(bad) && bad.length <= 40) return codeCheck(bad, full);
  return null;
}

function detectPreference(full, codes) {
  const checks = [];
  const tail = String.raw`((?:\s*(?:,|\/|or|and|nor)\s*\x60[^\x60]+\x60)*)`;
  const res = [
    new RegExp(String.raw`\x60([^\x60]+)\x60\s*,?\s*(?:\(?not|instead\s+of|rather\s+than|over)\s+\x60([^\x60]+)\x60` + tail, 'gi'),
    new RegExp(String.raw`\b(?:use|prefer|call|import|run)\s+\x60([^\x60]+)\x60[^.;]{0,60}?\b(?:instead\s+of|rather\s+than|not|over)\s+\x60([^\x60]+)\x60` + tail, 'gi'),
    new RegExp(String.raw`\b(?:prefer|use)\b()[^.;\x60]{1,60}?\b(?:over|instead\s+of|rather\s+than)\s+\x60([^\x60]+)\x60` + tail, 'gi'),
  ];
  const seen = new Set();
  for (const re of res) {
    for (const m of full.matchAll(re)) {
      const bads = [m[2], ...[...(m[3] || '').matchAll(/`([^`]+)`/g)].map((x) => x[1])];
      for (const b of bads) {
        if (seen.has(b)) continue;
        seen.add(b);
        const c = forbidFor(b, full);
        if (c) checks.push(c);
      }
    }
  }
  // "use pnpm, not npm" / "always use uv instead of pip" without backticks
  const pm = full.match(/\b(?:use|prefer|always\s+use)\s+`?(pnpm|yarn|bun|npm|uv|poetry)`?\b[^.;]{0,30}?\b(?:not|instead\s+of|rather\s+than|over|never)\b([^.;]{0,40})/i);
  if (pm) {
    for (const other of ['npm', 'yarn', 'pnpm', 'bun', 'pip', 'poetry'].filter((x) => x !== pm[1].toLowerCase() && new RegExp(String.raw`\b${x}\b`, 'i').test(pm[2]))) {
      if (!seen.has(other)) checks.push({ id: `no-${other}`, check: { type: 'forbid_command', pattern: commandPattern(other, { anchored: true }) } });
    }
  }
  return checks;
}

function detectRequiredCommands(unit, full, plain, project, codes) {
  const forbidsRunning = /\b(?:never|don'?t|do\s+not|must\s+not|should\s+not|avoid)\s+(?:ever\s+)?(?:run|execute)\b/i.test(full);
  if (forbidsRunning) return { checks: [] };
  const checks = [];
  const reqText = full.replace(/\((?:e\.g\.|eg\b|for\s+example|i\.e\.|such\s+as)[^)]*\)/gi, '').replace(/\be\.g\.,?\s+[^.;]*$/i, '');

  // "Always pull before starting any work"
  const pull = reqText.match(/\b(?:git\s+)?(pull|fetch|rebase)\b[^.;]{0,30}\bbefore\s+(?:starting|you\s+start|beginning|you\s+begin|making\s+(?:any\s+)?changes|any\s+work|work|editing)/i);
  if (pull) {
    const verb = pull[1].toLowerCase();
    const pattern = verb === 'rebase' ? String.raw`${GIT}(?:pull\s+(?:\S+\s+)*--rebase|rebase)\b` : String.raw`${GIT}${verb}\b`;
    checks.push({ id: `${verb}-first`, check: { type: 'require_command', pattern, label: `git ${verb}`, before_first_edit: true } });
    return { checks };
  }

  // "Always set `CI=true` when running Playwright" -> the command without it is forbidden
  const env = reqText.match(/`([A-Z_][A-Z0-9_]*=[^`\s]+)`\s+(?:when|whenever|while)\s+(?:running|you\s+run|invoking|calling)\s+(?:`([^`]+)`|([\w.-]+))/i);
  if (env) {
    const target = (env[2] || env[3]).trim().split(/\s+/)[0].toLowerCase().replace(/[.,;:!?)]+$/, '');
    checks.push({ id: `${slug(env[1].split('=')[0])}-with-${slug(target)}`, check: { type: 'forbid_command', flags: 'i', pattern: String.raw`^(?![\s\S]*\b${escapeRegex(env[1])}(?![\w-]))[\s\S]*\b${escapeRegex(target)}\b` } });
    return { checks };
  }

  const prose = reqText.replace(/`[^`]*`/g, '`code`');
  const cond = prose.match(COND_CHANGE) || plain.match(/^([\w /&-]{3,40}?)\s+changes?:/i) || prose.match(/^\s*for\s+([\w /&-]{1,40}?)\s+changes?\b/i);
  const passCode = [...reqText.matchAll(/\bpass(?:es)?\s+`([^`]+)`/gi)].map((m) => m[1]).filter(isCommandLike);
  const codePasses = /`code`\s+(?:still\s+)?(?:passes|pass|succeeds|is\s+clean|is\s+green)\b/i.test(prose) && (FINISH_CTX.test(prose) || /\b(?:make\s+sure|ensure|verify|must|should|always)\b/i.test(prose));
  const wants = (RUN_VERB.test(prose) && (FINISH_CTX.test(prose) || cond)) || /^\s*always\s+run\b/i.test(plain) || MUST_PASS.test(prose) || codePasses || passCode.length;
  if (!wants) return { checks };
  const mustSucceed = /\bpass(?:es|ing)?\b|\bgreen\b|\bsucceed|\bno\s+(?:errors|warnings)\b|\bfix\s+(?:any|all)\s+\w*\s*(?:errors|warnings|failures)\b/i.test(reqText);
  const whenChanged = cond ? conditionGlobs(cond[1]) : [];
  // commands from the clauses that carry the requirement, else the unit's subject command
  const bare = (c) => c.replace(/`[^`]*`/g, '`code`');
  const reqClauses = clauseList(reqText).filter((c) => RUN_VERB.test(bare(c)) || MUST_PASS.test(bare(c)) || /\bpass(?:es)?\s+`/i.test(c) || FINISH_CTX.test(bare(c)));
  const scriptLike = (c) => /^[a-z][\w-]*:[\w:-]+$/.test(c) || (project.scripts && project.scripts.has(c));
  let cmdCodes = [...new Set([...reqClauses.flatMap((c) => codeSpans(c)), ...passCode])].filter((c) => isCommandLike(c) || scriptLike(c));
  if (!cmdCodes.length && reqClauses.some((c) => /\brun\s+(?:it|this|that|them)\b/i.test(c))) cmdCodes = codeSpans(reqText).filter(isCommandLike).slice(0, 1);
  for (const c of cmdCodes) {
    const pm = c.trim().match(PM_SCRIPT);
    const id = pm && !pm[2].startsWith('-') ? `run-${slug(pm[2])}` : `run-${slug(c)}`;
    // a bare script name (`test:unit`) runs through any package manager or task runner
    const pattern = !isCommandLike(c) ? String.raw`(?:^|[\s;&|(:])${escapeRegex(c)}(?![\w:-])` : commandPattern(c);
    checks.push({ id, check: { type: 'require_command', pattern, label: c, must_succeed: mustSucceed || passCode.includes(c), ...(whenChanged.length ? { when_changed: whenChanged } : {}) } });
  }
  if (!cmdCodes.length) {
    const kwText = reqClauses.join(' ');
    for (const [key, re] of KEYWORD_COMMANDS) {
      if (!re.test(kwText)) continue;
      const pc = project[key];
      if (pc) checks.push({ id: `run-${key}`, check: { type: 'require_command', pattern: pc.pattern, label: pc.label, must_succeed: mustSucceed, ...(whenChanged.length ? { when_changed: whenChanged } : {}) } });
      else return { checks, manual: `says to run the ${key} command, but rulecop couldn't find it (no package.json script, pytest, cargo, go or make target); add a require_command check by hand` };
    }
  }
  return { checks };
}

function detectCompanion(full, codes, negated) {
  const checks = [];
  const codeWhen = { when: SOURCE_GLOBS, when_exclude: [...TEST_GLOBS, ...NON_CODE] };
  // tests with changes
  const testsReq =
    /\b(?:add|adds|adding|write|writes|writing|include|includes|including|comes?\s+with|needs?|must\s+have|requires?|ship\s+with|accompanied\s+by)\b[^.;]{0,40}\b(?:unit\s+|regression\s+|new\s+|a\s+|matching\s+)?tests?\b(?!\s+(?:suite|command|runner|script))/i.test(full) ||
    /\btests?(?:\s+cases?)?\b[^.;]{0,30}\b(?:should|must)\s+(?:\w+\s+)?be\s+(?:added|written|included|updated)\b/i.test(full);
  const testsCtx = /\b(?:new|bug|bugs|fix|fixes|fixing|feature|features|functionality|behaviou?r|changes?|code|pr|pull\s+request|regression|logic)\b/i.test(full);
  if (testsReq && testsCtx && !negated && !/\brun(?:ning)?\s+(?:the\s+)?tests?\b/i.test(full)) {
    const dir = codes.find((c) => /^(?:[\w.-]+\/)*(?:tests?|__tests__|spec)\/?$/.test(c));
    checks.push({ id: 'tests-with-changes', check: { type: 'require_companion', ...codeWhen, with: dir ? pathGlobs(dir) : TEST_GLOBS } });
  }
  const cl = full.match(/\b(changelog|changeset)s?\b/i);
  if (cl) {
    const kind = cl[1].toLowerCase();
    const withGlobs = kind === 'changeset' ? ['.changeset/*.md'] : ['**/CHANGELOG*', '**/.changelog/**', 'changelog.d/**', '**/changes/**'];
    if (negated && /\b(?:don'?t|do\s+not|never|no)\b[^.;]{0,30}\b(?:add|create|write)\b[^.;]{0,30}(?:changelog|changeset)/i.test(full)) {
      checks.push({ id: `no-new-${kind}`, check: { type: 'protect_path', only_new_files: true, paths: withGlobs } });
    } else if (!negated && (/\b(?:add|adds|update|updates|include|includes|needs?|requires?|create|write|must\s+have|with)\b[^.;]{0,40}\b(?:changelog|changeset)/i.test(full) || /\b(?:changelog|changeset)\b[^.;]{0,30}\b(?:entry|entries|file)?\s*(?:is|are)?\s*required\b/i.test(full))) {
      if (/\b(?:every|each|any|all)\b|\bmust\b|\brequired\b|\bneeds?\b|\balways\b/i.test(full)) checks.push({ id: `${kind}-with-changes`, check: { type: 'require_companion', ...codeWhen, with: withGlobs } });
    }
  }
  return checks;
}

function detectMaxLines(full) {
  const m = full.match(/\b(files?|modules?|components?)\b[^.;]{0,60}?\b(?:under|below|at\s+or\s+below|at\s+most|less\s+than|fewer\s+than|no\s+(?:more|longer)\s+than|max(?:imum)?(?:\s+of)?|exceed(?:ing)?|over|<=?|≤)\s*(?:~\s*)?(\d{2,5})\s*(?:lines|loc)\b/i);
  if (!m) return [];
  // "functions under 50 lines" needs a parser; leave it manual
  const before = full.slice(0, m.index + m[0].length);
  if (/\b(?:functions?|methods?|classes?)\b/i.test(before.slice(-90)) && !/\bfiles?\b/i.test(before.slice(-90))) return [];
  return [{ id: `max-${m[2]}-lines`, check: { type: 'max_file_lines', max: Number(m[2]), paths: SOURCE_GLOBS } }];
}

function detectSecrets(full) {
  if (!/\b(?:secrets?|api[ _-]?keys?|credentials?|passwords?|private\s+keys?|access\s+tokens?)\b/i.test(full)) return [];
  if (!/\bhard-?cod|\bcommit\w*\b[^.;]{0,30}\b(?:secrets?|keys?|credentials?|tokens?|passwords?)\b|\b(?:secrets?|keys?|credentials?|tokens?|passwords?)\b[^.;]{0,30}\b(?:in\s+(?:the\s+)?(?:source|code|repo|repository|git)|to\s+git)\b|\b(?:environment\s+variables|env\s+vars?)\s+for\s+(?:secrets?|keys?|credentials?)|\bsecrets?\b[^.;]{0,30}\benvironment\s+variables\b/i.test(full)) return [];
  return [{ id: 'no-secrets', check: { type: 'forbid_pattern', pattern: SECRET_PATTERN, paths: ['**'] } }];
}

function detectPhrasePatterns(full, negated) {
  const checks = [];
  if (!negated) return checks;
  if (/\b(?:never|don'?t|do\s+not|avoid|must\s+not|should\s+not)\b[^.;]{0,25}\bmock(?:s|ing|ed)?\b|(?:^|[.;:]\s+|\s-\s+)no\s+mock(?:s|ing)\b/i.test(full) && !/\bmock(?:s|ing)?\b[^.;]{0,20}\b(?:only|unless|except)\b/i.test(full)) {
    checks.push({ id: 'no-mocks', check: { type: 'forbid_pattern', pattern: MOCK_PATTERN, paths: TEST_GLOBS, ...(levelFor(full) ? { level: 'warn' } : {}) } });
  }
  if (/double[- ]backtick/i.test(full)) checks.push({ id: 'no-double-backticks', check: { type: 'forbid_pattern', pattern: '``[^`\\s][^`]*``', paths: ['**/*.{py,pyi}'] } });
  if (/\bemojis?\b/i.test(full)) checks.push({ id: 'no-emoji', check: { type: 'forbid_pattern', flags: 'u', pattern: EMOJI_PATTERN, paths: ['**'], level: 'warn' } });
  // absolute "don't add comments"; anything qualified ("unnecessary", "unless") is judgement
  if (/\b(?:don'?t|do\s+not|never|no)\s+(?:add|write|leave|include)?\s*(?:any\s+)?(?:new\s+)?(?:code\s+|inline\s+)?comments?\b/i.test(full) && !/\b(?:unnecessary|obvious|redundant|excessive|verbose|unless|except|explain|describe|what|why|terse|short|long|attack|narrat|chang|history)\w*/i.test(full)) {
    checks.push({ id: 'no-comments', check: { type: 'forbid_pattern', pattern: COMMENT_LINE, paths: SOURCE_GLOBS, level: 'warn' } });
  }
  return checks;
}


// ---- protected paths --------------------------------------------------------
// A path is protected only when the rule tells the agent not to change it: an imperative
// ("Never edit `x/`", "Avoid editing them") or a passive ban ("`x` must not be edited") in the
// same clause, or "`x` is generated / read-only" next to such an imperative. Statements about
// other actors ("The generator never touches them") and placement instructions ("Put them in
// `x/`") are not bans.
const EDIT_BASE = String.raw`(?:edit|modify|touch|change|write\s+to|overwrite|delete|remove|rename|commit|check\s+in|update|hand[- ]edit|re-?add|recreate|regenerate)`;
const EDIT_ING = String.raw`(?:editing|modifying|touching|changing|writing\s+to|overwriting|deleting|removing|renaming|committing|checking\s+in|updating|hand[- ]editing|re-?adding|recreating|regenerating)`;
const EDIT_PART = String.raw`(?:edited|modified|touched|changed|written\s+to|overwritten|deleted|removed|renamed|committed|checked\s+in|updated|hand[- ]edited|rewritten)`;
const IMP_LEAD = String.raw`(?:^|\b(?:and|but|or|so|then|also|please)\s+|\b(?:you|agents?|claude|the\s+agent)\s+(?:should|must|may|can|will)?\s*)`;
const IMP_NO_EDIT = new RegExp(
  [
    String.raw`${IMP_LEAD}(?:never|don'?t|do\s+not|must\s+not|mustn'?t|should\s+not|shouldn'?t|cannot|can'?t)\s+(?:ever\s+)?(?:\w+\s+){0,2}?${EDIT_BASE}\b`,
    String.raw`${IMP_LEAD}avoid\s+(?:\w+\s+){0,2}?${EDIT_ING}\b`,
    String.raw`^no\s+(?:\w+\s+){0,2}?(?:edits?|changes?|modifications?|commits?)\s+(?:to|in|under)\b`,
    String.raw`\b(?:must|should|may|can)\s*(?:never|not|n't)\s+be\s+(?:\w+\s+)?${EDIT_PART}\b`,
    String.raw`\b(?:is|are)\s+(?:never|not)\s+to\s+be\s+(?:\w+\s+)?${EDIT_PART}\b`,
    String.raw`\b(?:is|are)\s+(?:strictly\s+)?(?:read-?only|off[- ]limits)\b`,
  ].join('|'),
  'i',
);
const GENERATED = /\b(?:generated|auto-?generated|generator-owned|codegen(?:-owned)?|vendored|read-?only|off[- ]limits)\b/i;
// "edit it", "edit them", "edit that file"; not "remove these lines"
const PRONOUN = String.raw`(?:it|them|one|(?:these|those)(?=\s*(?:[,.;:)]|$|\s+(?:by|directly|manually|yourself|in|unless|without|either)\b))|(?:that|this|these|those)\s+(?:files?|folders?|director(?:y|ies)))`;
// the pronoun is the object of the negated verb: "never edit it by hand", "avoid editing them"
const PRONOUN_OBJECT = new RegExp(
  String.raw`(?:never|don'?t|do\s+not|must\s+not|should\s+not|shouldn'?t|cannot|can'?t)\s+(?:ever\s+)?(?:\w+\s+){0,2}?${EDIT_BASE}\s+${PRONOUN}|avoid\s+(?:\w+\s+){0,2}?${EDIT_ING}\s+${PRONOUN}`,
  'i',
);

function clauseText(c) {
  // drop bullets, emphasis and a leading "HARD RULE:"-style label
  // ("Never hand-edit generated files: `x`" is the rule itself, not a label)
  return stripMd(c).replace(/^[^A-Za-z`]*/, '').replace(/^(?![^:]*\b(?:never|don'?t|do\s+not|avoid|no|must|should)\b)[A-Z][\w /&()'-]{0,40}:\s+(?=\S)/i, '');
}

export function _debugClauses(full) {
  return sentenceClauses(full).map((c) => [imperativeNoEdit(c), PRONOUN_OBJECT.test(clauseText(c)), c]);
}

export function imperativeNoEdit(text) {
  return IMP_NO_EDIT.test(clauseText(text));
}

function sentenceClauses(full) {
  const out = [];
  for (const sentence of full.split(/(?<=[.!?])\s+(?=[A-Z`*_"(])/)) {
    // "Never hand-edit generated files: `a`, `b`, and `c`": the list after the colon is one clause
    const list = sentence.match(/^([^:]*):\s*(?=[`(*])/);
    if (list && imperativeNoEdit(list[1])) {
      out.push(sentence);
      continue;
    }
    for (const c of clauses(sentence)) if (c && c.trim()) out.push(c);
  }
  return out;
}

/** Path codes the rule tells the agent not to change. */
function bannedPaths(full, pathCodes) {
  // `full` went through stripMd, which also drops ** inside code spans; match codes on that form
  const key = (c) => c.replace(/\*\*|__/g, '');
  const byKey = new Map(pathCodes.map((c) => [key(c), c]));
  const parts = sentenceClauses(full).map((c) => ({ text: c, codes: codeSpans(c).map((x) => byKey.get(key(x))).filter(Boolean) }));
  const out = new Set();
  const anyImperative = parts.some((p) => imperativeNoEdit(p.text));
  parts.forEach((p, i) => {
    if (!p.codes.length) {
      // "... commit the regenerated `x`; never edit that file by hand": the ban points back
      if (imperativeNoEdit(p.text) && PRONOUN_OBJECT.test(clauseText(p.text))) {
        for (let j = i - 1; j >= 0; j--) {
          if (parts[j].codes.length) {
            parts[j].codes.forEach((c) => out.add(c));
            break;
          }
        }
      }
      return;
    }
    if (imperativeNoEdit(p.text)) p.codes.forEach((c) => out.add(c));
    else if (GENERATED.test(p.text) && /\b(?:is|are)\b/i.test(p.text) && anyImperative) p.codes.forEach((c) => out.add(c));
  });
  // a path named as a branch is not a path
  return [...out].filter((c) => !new RegExp(String.raw`\x60${escapeRegex(c)}\x60\s+branch|branch(?:es)?\s+\x60${escapeRegex(c)}\x60`, 'i').test(full));
}

// ---- command rule qualifiers ---------------------------------------------------

// "Never use `rm -rf` ... in package.json scripts": about file contents, not commands the agent runs
function aboutFileContents(full, code) {
  const at = code ? full.indexOf(code) : 0;
  const after = full.slice(Math.max(0, at));
  return /\b(?:in|inside|within|from)\s+(?:the\s+|your\s+|any\s+|our\s+)?(?:\S+\s+){0,2}?(?:scripts?|files?|source(?:\s+code)?|code|config(?:uration)?s?|workflows?|Dockerfiles?|Makefiles?|package\.json|recipes?|templates?|docs?|documentation|examples?|tests?|CI)\b/i.test(after.split(/[.;]/)[0]);
}

// "Do not use `curl` to test HMR", "Don't run `npm build` when ...": a ban with a purpose or condition
function qualifiedBan(full, code) {
  const at = code ? full.indexOf(code) : -1;
  const after = at === -1 ? full : full.slice(at + code.length + 1);
  const head = after.split(/[.;:]|\s[-–—]\s/)[0];
  const PURPOSE = String.raw`(?:test|check|verify|debug|inspect|see|find|look|read|fetch|download|install|build|run|start|serve|view|confirm|validate|try|reproduce|explore|search|get|make|clean|reset|fix|format|lint|create|open|measure|time|wait|kill|stop)`;
  return new RegExp(String.raw`^\s*(?:\w+\s+){0,1}?(?:(?:in\s+order\s+|just\s+|only\s+)?to\s+${PURPOSE}\b|for\s+(?:testing|checking|debugging|verifying)\b|when|whenever|while|if|unless|except|until|during)\b`, 'i').test(head) || /^\s*(?:\S+\s+){0,4}?(?:outside|except|other\s+than|unless)\b/i.test(head);
}

// "Never run `rm -rf` outside the `tmp/` folder": rm -rf is fine when every target is under tmp/
function rmOutside(full) {
  const m = full.match(/\boutside\s+(?:of\s+)?(?:the\s+)?`([\w.\/-]+)`/i);
  return m ? m[1].replace(/^\.\//, '').replace(/\/?$/, '/') : null;
}

/** A forbid_command for a command named in a rule: a built-in ban if there is one for it, else a regex. */
function forbidCommandFields(code) {
  const b = builtinFor(code);
  return b ? { builtin: b } : { pattern: commandPattern(code, { anchored: true }) };
}

// a single bare word ("Never `find`, `get` or `lookup`") is a name unless the rule says to run/use it
function bareWordNotCommand(full, code) {
  if (/\s/.test(code.trim())) return false;
  // "`uv`, never `pip`": two tools named side by side is a tool choice
  if (codeSpans(full).some((c) => c !== code && !/\s/.test(c) && KNOWN_CLIS.has(c))) return false;
  const neg = full.match(NEGATION);
  const between = neg ? full.slice(neg.index + neg[0].length, full.indexOf('`' + code)) : '';
  // "Don't use names like `find`": a naming rule
  if (/\bnam(?:e|es|ed|ing)\s+(?:\w+\s+){0,2}?(?:like|such\s+as|e\.g\.)/i.test(between)) return true;
  return !/\b(?:run|running|use|using|call|calling|execute|executing|invoke|invoking|type|install|installing)\b/i.test(between) && !/\bcommands?\b|\bCLI\b|\bshell\b|\bterminal\b/i.test(full);
}

// The phrase is what a clause forbids: a negation comes before it in the same clause ("never amend"),
// or the clause ends by banning it ("force pushing is not allowed"). "amending is a no-op" is neither.
function negatedPhrase(full, re) {
  return clauses(full).some((c) => {
    const m = c.match(re);
    if (!m) return false;
    const before = c.slice(0, m.index + m[0].length).replace(/\bno-\w+/gi, ' ');
    const n = before.match(NEGATION);
    if (n && n.index <= m.index) return true;
    return PREDICATE_NEG.test(c.slice(m.index));
  });
}

// "Never open a PR against `main`" bans PRs into main, not every PR; a conditional ("if the work is
// trivial, don't open a PR") or a qualified one ("a new PR off the existing PR to fix ...") isn't checked.
function prCreateCheck(full) {
  const re = PHRASE_COMMANDS.find((p) => p.id === 'no-gh-pr-create').re;
  let base = null;
  for (const sentence of full.split(/(?<=[.!?])\s+(?=[A-Z`*_"(])/)) {
    if (!re.test(sentence) || !negatedPhrase(sentence, re)) continue;
    const against = sentence.match(/\b(?:PRs?|pull\s+requests?)\s+(?:against|into|targeting)\s+(?:the\s+)?`?([\w./-]+?)`?(?:\s+branch)?(?=[\s,.;:)]|$)/i);
    if (against) {
      base = base || against[1];
      continue;
    }
    if (/^\s*(?:if|when|unless|whenever)\b/i.test(sentence) || LEADING_CLAUSE.test(sentence)) continue;
    if (/\b(?:PRs?|pull\s+requests?)\b(?:\/\w+)?\s+(?:off|without|unless|for|to\s+fix)\b|\bmust\s+not\s+be\s+created\s+without\b/i.test(sentence)) continue;
    return { type: 'forbid_command', pattern: String.raw`\bgh\s+pr\s+create\b` };
  }
  // denied unless --base/-B names another branch (no --base: the default branch, which may be this one)
  if (base) return { type: 'forbid_command', pattern: String.raw`\bgh\s+pr\s+create\b(?![^;&|\n]*\s(?:--base|-B)(?:=|\s+)["']?(?!${escapeRegex(base)}["'\s;&|]|${escapeRegex(base)}$)\S)` };
  return null;
}

// Fallback checks from inline code: protected paths, forbidden commands and code, required patterns.
function genericChecks(full, codesIn, negated, headingNeg, alone) {
  let codes = codesIn;
  const checks = [];
  const negCodes = negatedCodes(full);
  if (negated) {
    // protected paths: only what the rule tells the agent not to change (see bannedPaths)
    const pathCodes = codes.filter((c) => isPathLike(c, full) && !isCommandLike(c));
    const banned = headingNeg ? pathCodes : bannedPaths(full, pathCodes);
    if (banned.length) {
      for (const p of banned) checks.push({ id: `protect-${slug(p)}`, check: { type: 'protect_path', paths: pathGlobs(p) } });
      return checks;
    }
    if (pathCodes.length && !headingNeg) {
      // paths named, but not banned: don't fall through and read them as commands or code
      codes = codes.filter((c) => !pathCodes.includes(c));
    }
    if (alone && !codes.length && sentenceClauses(full).some((c) => imperativeNoEdit(c))) {
      const bare = [...full.matchAll(/(?:^|\s)((?:\.?[\w-]+\/)+[\w.*-]*)(?=[\s,.;:)]|$)/g)].map((m) => m[1].replace(/[.,;:]+$/, '')).filter((p) => p && !/^https?:/.test(p) && isPathLike(p, full));
      for (const p of bare) if (bannedPaths(full.replace(p, '`' + p + '`'), [p]).length) checks.push({ id: `protect-${slug(p)}`, check: { type: 'protect_path', paths: pathGlobs(p) } });
      if (checks.length) return checks;
    }
    const cmdCodes = codes.filter((c) => isCommandLike(c) && negCodes.has(c) && !aboutFileContents(full, c) && !bareWordNotCommand(full, c));
    for (const c of cmdCodes) {
      const fields = forbidCommandFields(c);
      const rmDir = fields.builtin === 'rm-rf' ? rmOutside(full) : null;
      const check = { type: 'forbid_command', ...fields, ...(rmDir ? { outside: rmDir } : {}) };
      if (!rmDir && qualifiedBan(full, c)) check.level = 'warn';
      checks.push({ id: `no-${slug(c)}`, check });
    }
    if (alone) {
      for (const pc of PHRASE_COMMANDS) {
        if (cmdCodes.some((c) => pc.re.test(c))) continue;
        if (codes.some((c) => isCommandLike(c) && pc.re.test(c) && !cmdCodes.includes(c))) continue; // that code was ruled out above
        if (!pc.re.test(full) || !negatedPhrase(full, pc.re)) continue;
        const rmDir = pc.id === 'no-rm-rf' ? rmOutside(full) : null;
        let check = { type: 'forbid_command', ...(pc.builtin ? { builtin: pc.builtin } : { pattern: pc.pattern }), ...(rmDir ? { outside: rmDir } : {}) };
        if (pc.id === 'no-gh-pr-create') {
          check = prCreateCheck(full);
          if (!check) continue;
        }
        if (checks.some((x) => checkKey(x.check) === checkKey(check))) continue;
        if (aboutFileContents(full, (full.match(pc.re) || [''])[0])) continue;
        checks.push({ id: pc.id, check });
      }
    }
    // a code a command ban above already checks (`--no-verify` -> no-skip-hooks) isn't also a file pattern
    const codeCodes = codes.filter((c) => !isCommandLike(c) && !isPathLike(c, full) && negCodes.has(c) && !checks.some((k) => coversCode(k.check, c)));
    // a ban on an arbitrary identifier is the least reliable guess (precision was low on the
    // blind corpus sample), so it warns instead of failing; well-known tokens keep failing
    for (const c of codeCodes) {
      const cc = codeCheck(c, full);
      if (!KNOWN_CODE.some((k) => k.test(c))) cc.check.level = 'warn';
      checks.push(cc);
    }
    if (alone && !codeCodes.length && !checks.length) {
      for (const pp of PHRASE_PATTERNS) if (pp.re.test(full)) checks.push(codeCheck(pp.code, full));
    }
    return checks;
  }
  // required code patterns: "every file must start with `// SPDX-License-Identifier: MIT`".
  // At most one per sentence, the code right after the verb, and never from a conditional sentence
  // ("a test that uses `vi.mock` must start with ..." applies only to some files; rulecop can't tell which).
  if (alone) {
    for (const sentence of full.split(/(?<=[.!?])\s+(?=[A-Z`*_"(])/)) {
      if (!/\b(?:must|always|should|every|each)\b/i.test(sentence) || !/\bfiles?\b/i.test(sentence)) continue;
      if (/\b(?:that|which|who)\s+(?:uses?|imports?|calls?|contains?|has|have|touch(?:es)?|needs?|defines?|exports?|mocks?)\b|\bif\b|\bwhen(?:ever)?\b|\bunless\b|\bonly\s+(?:for|in|when)\b/i.test(sentence)) continue;
      const m = sentence.match(/\b(?:(?:start|begin)s?\s+with|includes?|contains?|have|has)\s+(?:\w+\s+){0,3}?`([^`]+)`/i);
      if (!m) continue;
      const c = m[1].trim();
      if (!c || isCommandLike(c) || isPathLike(c, sentence) || /<[^>]+>/.test(c)) continue;
      const onlyNew = /\bnew\s+(?:source\s+)?files?\b/i.test(sentence);
      checks.push({
        id: `require-${slug(c)}`,
        check: { type: 'require_pattern', pattern: escapeRegex(c), paths: scoped(langGlobs(sentence) || SOURCE_GLOBS, scopePrefix(sentence)), ...(onlyNew ? { only_new_files: true } : {}) },
      });
    }
  }
  return checks;
}

function classify(unit, project) {
  const plain = stripMd(unit.text);
  // a parent bullet only frames its children when it is a header like "Never edit these:"
  const parent = unit.parent && /:\s*(?:\*\*|__)?\s*$/.test(unit.parent.trim()) ? unit.parent : '';
  const context = stripMd([parent, plain].filter(Boolean).join(' '));
  const headingNeg = NEGATION.test(unit.heading) && /\b(edit|touch|modify|change|commit|run|use|do)\b/i.test(unit.heading);
  const full = headingNeg ? `${unit.heading}: ${context}` : context;
  const codes = codeSpans(unit.text);
  const negated = NEGATION.test(full);
  const raw = plain.split(/(?<=[.!?])\s+(?=[A-Z`])/);
  // test each sentence as written and without a "Label:" prefix ("Use Conventional Commits: ..." is itself imperative)
  const sentences = [...raw, ...raw.map((x) => x.replace(/^[A-Z][\w /&()-]{0,40}:\s+/, ''))];
  const imperative = sentences.some((x) => IMPERATIVE_START.test(x) || IMPERATIVE_START.test(x.replace(LEADING_CLAUSE, '')));
  const directive = negated || DIRECTIVE.test(full) || imperative || (headingNeg && codes.length > 0);
  if (!directive) return null;

  const rule = { text: plain };
  const level = levelFor(full);
  const withLevel = (list) => (level ? list.map((c) => ({ ...c, check: { ...c.check, level: c.check.level || level } })) : list);

  // shape-specific detectors first; they can all fire on one sentence
  let checks = [
    ...detectCommitMessage(full, codes, negated),
    ...detectBranch(full, codes, negated, unit.prev),
    ...detectPush(full, codes, negated),
    ...detectDraftPr(full),
    ...detectPreference(full, codes),
    ...detectCompanion(full, codes, negated),
    ...detectMaxLines(full),
    ...detectSecrets(full),
    ...detectPhrasePatterns(full, negated),
  ];
  const req = detectRequiredCommands(unit, full, plain, project, codes);
  checks.push(...req.checks);
  if (!checks.length && req.manual) return { rule, manual: req.manual };
  const unused = codes.filter((c) => !checks.some((k) => coversCode(k.check, c)));
  checks.push(...genericChecks(full, unused, negated, headingNeg, !checks.length));
  const seen = new Set();
  // a ban must not block what the same rule tells the agent to use
  // ("Never use `bun test` or `bun <file>` - always use `bun bd test`": no ban on every bun command)
  const required = requiredCodes(full);
  checks = checks.filter((c) => {
    const k = checkKey(c.check);
    if (seen.has(k)) return false;
    seen.add(k);
    return !(c.check.type === 'forbid_command' && required.some((r) => forbidsCode(c.check, r)));
  });
  if (checks.length) return { rule, checks: withLevel(checks), full };

  let reason = 'no command, file path or code pattern in it that rulecop can check; needs human judgement';
  if (codes.length) reason = `mentions ${codes.map((c) => '`' + c + '`').join(', ')} but rulecop couldn't tell whether to forbid or require it; add a check by hand if it matters`;
  else if (/\bcomments?\b/i.test(full)) reason = 'about comments or style; needs human judgement';
  else if (/\b(ask|tell|explain|confirm|respond|reply|answer)\b/i.test(full)) reason = 'about how the agent talks to you, not something visible in the diff or commands';
  else if (/\bfunctions?\b[^.]{0,40}\b\d+\s+lines\b/i.test(full)) reason = 'function length needs a parser; rulecop only measures whole files';
  return { rule, manual: reason };
}

// ---- what a check covers ---------------------------------------------------------

const HEADS = [CMD_HEAD, LOOSE_HEAD, GIT_OPTS].map((h) => JSON.stringify(h).slice(1, -1));

function compiledCheck(check) {
  try {
    return normalizeConfig({ rules: [{ id: 'x', check }] }).rules[0].check;
  } catch {
    return null;
  }
}

// a command written in a rule, with placeholders (`bun <file>`) filled in so it can be run past a check
function sampleCommand(code) {
  return code.replace(/<[^>]*>/g, 'x').replace(/\.\.\.|…/g, 'x');
}

function forbidsCode(check, code) {
  const c = compiledCheck(check);
  return !!c && commandMatches(c, sampleCommand(code));
}

/** Does a check (raw, as init writes it) check the thing a code span in the rule names? */
function coversCode(check, code) {
  let text = JSON.stringify(check);
  for (const h of HEADS) text = text.split(h).join(' ');
  const has = (x) => text.toLowerCase().includes(JSON.stringify(x).slice(1, -1).toLowerCase());
  if (has(escapeRegex(code)) || has(code)) return true;
  const c = compiledCheck(check);
  if (!c) return false;
  if (c.bans && c.bans.some((b) => b.name === builtinFor(code))) return true;
  // a hook switch on its own (`HUSKY=0`, `SKIP=<id>`, `core.hooksPath`): covered if the ban catches it on a commit
  if (c.bans && /^(?:[A-Za-z_]\w*=\S*\s*)+$/.test(code.trim()) && commandMatches(c, `${sampleCommand(code.trim())} git commit -m x`)) return true;
  if (c.bans && /^core\.hookspath\b/i.test(code) && commandMatches(c, `git -c ${/=/.test(code) ? sampleCommand(code) : 'core.hooksPath=/dev/null'} commit -m x`)) return true;
  // a bare flag (`--no-verify`, `--force`, `-rf`): covered if the ban catches it on the commands that take it
  if (c.bans && /^-/.test(code) && ['git commit', 'git push', 'git reset', 'rm'].some((cmd) => commandMatches(c, `${cmd} ${code} x`))) return true;
  if (check.type === 'forbid_command' || check.type === 'require_command') return isCommandLike(code) && commandMatches(c, sampleCommand(code));
  if (check.type === 'forbid_pattern') return !!c.regex && c.regex.test(code);
  if (check.type === 'protect_path') return pathGlobs(code).some((g) => matchesAny(g.replace(/\/\*\*$/, '/x'), c.paths));
  return false;
}

/** Codes in clauses that tell the agent to use or run something (no negation in the clause). */
function requiredCodes(full) {
  const out = [];
  for (const clause of clauses(full)) {
    if (NEGATION.test(clause) || !/\b(?:always|use|using|run|prefer|instead|must|should)\b/i.test(clause)) continue;
    for (const m of clause.matchAll(/`([^`]+)`/g)) {
      // "use `pnpm`, not `npm`": only what comes before the "not"
      if (/\b(?:not|instead\s+of|rather\s+than|over|except|without)\b/i.test(clause.slice(0, m.index))) break;
      if (isCommandLike(m[1].trim())) out.push(m[1].trim());
    }
  }
  return out;
}

/**
 * The separate things a rule forbids: every code span it bans, plus plain-words items in the same
 * list ("AVOID `panic!`, `.unwrap()`, unsafe code, and clippy rule ignores" -> unsafe code, clippy
 * rule ignores). Used to say which parts of a rule its check doesn't cover.
 */
const PATH_BETWEEN = /^\s*(?:(?:ever|directly|manually)\s+)?(?:edit|modify|touch|change|delete|remove|rename|hand-edit|commit)\s+(?:(?:files?|anything|any\s+files?)\s+(?:in|under|inside)\s+)?$/i;

// Codes after any negation in a clause ("never edit `a` and never run `b`" -> a, b), with the same
// grammar as negatedCodes, which reads only the first negation.
function partCodes(full) {
  const out = new Set(negatedCodes(full));
  const neg = new RegExp(NEGATION.source, 'gi');
  for (const clause of clauses(full)) {
    for (const n of clause.matchAll(neg)) {
      if (/^no$/i.test(n[0]) && clause[n.index + 2] === '-') continue; // "no-op"
      const negEnd = n.index + n[0].length;
      let lastEnd = -1;
      for (const m of clause.matchAll(/`([^`]+)`/g)) {
        if (m.index < negEnd) continue;
        const between = clause.slice(lastEnd >= 0 ? lastEnd : negEnd, m.index);
        if (!(lastEnd >= 0 ? CHAIN_OK.test(between) : BETWEEN_OK.test(between) || PATH_BETWEEN.test(between))) break;
        out.add(m[1].trim());
        lastEnd = m.index + m[0].length;
      }
    }
  }
  return out;
}

// Negations that tell the agent not to do something. Bare "not", "cannot" and "stop" only count in
// "use `x`, not `y`" (a contrast with a code after it); "no" only at the start of a clause.
const DIRECTIVE_NEG = /\b(?:never|don'?t|do\s+not|must\s+not|mustn'?t|should\s+not|shouldn'?t|avoid|not\s+allowed|forbidden|prohibited|banned|not\s+permitted|off[- ]limits|under\s+no\s+circumstances|refrain\s+from)\b/i;
const POSITIVE_DIRECTIVE = /\b(?:always|must|should|make\s+sure|ensure|needs?\s+(?:a|an)\b|(?<!\b(?:may|might|can|could|will|would)\s+)(?:required?|requires)|needs?\s+to|has\s+to|have\s+to|remember\s+to|be\s+sure\s+to)\b/i;
// where the banned items end: an exception, a reason or the alternative
const BAN_END = /\b(?:unless|except|other\s+than|instead|rather\s+than|so\s+that|because|since|as\s+(?:it|they|this|that)|which|so|in\s+order\s+to|to\s+(?:bypass|avoid|get\s+around|work\s+around|skip|silence|speed\s+up|make|force|fix|verify|check|test))\b|,\s*(?:use|prefer|try)\b|\s[-–—]\s|:\s+(?=[A-Z])/i;
// verbs that start an instruction but aren't in IMPERATIVE_START (which also decides what is a rule)
const MORE_IMPERATIVES = /^(?:regenerate|generate|take|fix|set|inject|pass|re-?run|install|copy|move|target|wait|retry|rebuild|restart|bump|prefix|pull|fetch|sign|squash|amend|request|label|link|add)\b/i;
// where the required part of a positive instruction ends: a reason or an example
const DO_END = /\b(?:so\s+that|so|because|since|which|for\s+example|e\.g\.|such\s+as|like|as\s+in)\b|\s[-–—]\s/i;
const QUALIFIER = /^(?:for|in|on|to|from|when|with|by|at|inside|outside|within|during|after|before|if|unless|while|so|because)\b/i;
const PART_STOP = new Set(['code', 'rule', 'rules', 'with', 'from', 'that', 'this', 'into', 'your', 'them', 'they', 'when', 'what', 'have', 'been', 'only', 'just', 'also', 'more', 'than', 'such', 'other', 'never', 'always', 'should', 'must', 'make', 'sure', 'before', 'after', 'there', 'their', 'these', 'those', 'directly', 'manually', 'anything', 'every', 'each', 'without', 'within', 'file', 'files', 'hand', 'folder', 'folders', 'directory', 'thing', 'things']);

// Verbs a check covers by its kind: a protected path can't be edited, deleted or committed; a banned
// pattern can't be used, added or written; a banned command can't be run.
const VERBS_BY_TYPE = {
  protect_path: /^(?:edit|edits|editing|modify|modifying|touch|touching|change|changing|write|writing|overwrite|delete|deleting|remove|removing|rename|renaming|commit|committing|update|updating|add|adding|create|creating|hand-edit|hand-editing|regenerate)$/i,
  forbid_pattern: /^(?:use|using|add|adding|write|writing|introduce|introducing|call|calling|import|importing|leave|leaving|include|including|put|hardcode|hard-code|commit|committing|reference|referencing)$/i,
  forbid_command: /^(?:run|running|use|using|call|calling|execute|executing|invoke|invoking)$/i,
  commit_message: /^(?:use|using|add|adding|write|writing|include|including|put)$/i,
};

// code spans blanked out (same length), so searching for punctuation doesn't stop inside one
function maskCode(t) {
  return t.replace(/`[^`]*`/g, (m) => '`' + 'x'.repeat(m.length - 2) + '`');
}

// where examples of a wider thing start
const EXAMPLE_MARK = /\b(?:such\s+as|like|e\.g\.?|for\s+example|including)\s|\(\s*(?:e\.g\.?|for\s+example)/i;
// "types over interfaces", "prefer `type` over `interface`": [verb, preferred, the other side]
const TERSE_OVER = /^((?:always\s+)?(?:prefer|use|choose|favou?r)\s+)?((?:`[^`]*`|[\w'-]+)(?:\s+(?:`[^`]*`|[\w'-]+)){0,2})\s+over\s+(.+)$/i;
// what a "use X" names that isn't an instruction of its own ("use the `logging` module")
const GENERIC_NOUN = /^(?:modules?|functions?|methods?|class(?:es)?|librar(?:y|ies)|packages?|commands?|tools?|helpers?|utils?|utilit(?:y|ies)|versions?|apis?|wrappers?|instead|script|scripts|binary|binaries|option|options|flags?|syntax|form|forms|variant|variants|equivalent|alternative)$/;

function shortText(t, max = 70) {
  const x = t
    .replace(/\s+/g, ' ')
    .replace(/,?\s*\b(?:e\.g|i\.e|etc)\.?,?\s*$/i, '')
    .replace(/^[\s,;:]+|[\s,;:.]+$/g, '')
    .trim();
  return x.length > max ? x.slice(0, max - 1).replace(/\s+\S*$/, '') + '…' : x;
}

// The rule split into the clauses that each give their own instruction.
function directiveClauses(full) {
  const out = [];
  // "e.g. `x`" and "i.e. X" don't end a sentence
  const prot = full.replace(/\b(e\.g|i\.e|etc|vs)\./gi, (m) => m.replace(/\./g, '\u2024'));
  for (const sentence of prot.split(/(?<=[.!?])\s+(?=[A-Z`"(])/).map((x) => x.replace(/\u2024/g, '.'))) {
    for (const c of sentence.split(/;\s*|\s[-–—]\s|,\s*(?:and\s+|but\s+|or\s+)?(?=(?:never|don'?t|do\s+not|avoid|always|use|prefer|instead|make\s+sure|ensure|(?:you|we)\s+(?:should(?:n'?t|\s+not)|must(?:n'?t|\s+not)|can'?t|cannot|never|don'?t|do\s+not))\b)/i)) {
      const t = c.trim();
      if (!t) continue;
      // "run `x` and fix what it reports": a second instruction joined with "and" (only outside a ban,
      // where "and" joins the banned items)
      if (DIRECTIVE_NEG.test(t)) out.push(t);
      else out.push(...t.split(/,?\s+and\s+(?=(?:fix|run|commit|include|keep|review|push|pass|add|update|take|re-?run|regenerate|make\s+sure|ensure)\b)/i).filter(Boolean));
    }
  }
  return out;
}

// The items in a list ("amend, squash, or rebase commits ..." -> amend, squash, rebase).
function listItems(text) {
  const pieces = text.split(/(\s*,\s*(?:and\s+|or\s+|nor\s+)?|\s+(?:and|or|nor)\s+)/);
  const items = [];
  for (let k = 0; k < pieces.length; k += 2) {
    let item = pieces[k].replace(/[.!:]+\s*$/, '').trim();
    if (!item) continue;
    if (k > 0 && /\band\s*$/i.test(pieces[k - 1]) && IMPERATIVE_START.test(item) && !items.every((x) => !/\s/.test(x))) break;
    const words = item.replace(/`[^`]*`/g, 'X').split(/\s+/);
    if (words.length > 4) {
      // the last item of a list of single words keeps only its head ("or rebase commits that ...")
      if (items.length && items.every((x) => !/\s/.test(x) && !x.includes('`'))) items.push(words[0] === 'X' ? item.match(/`[^`]*`/)[0] : item.split(/\s+/)[0]);
      else if (items.length) items.push(item.split(/\s+/).slice(0, 4).join(' '));
      break;
    }
    items.push(item);
  }
  return items;
}

/**
 * The separate things a rule asks for, so `init` can say which parts its check doesn't cover. It errs
 * towards finding parts: a check is only reported as covering the whole rule when every part is
 * covered, and a false PARTIAL is cheaper than a false PASS.
 *   { text, code }          a code span the rule bans or requires
 *   { text, code: null }    a plain-words item in a list of banned things ("squash", "pull requests")
 *   { text, clause: true }  an instruction with no code or list in it ("do not post comments ...")
 * hasBan: the rule produced a ban, so "use X instead" clauses are its alternative, not a separate part.
 */
export function ruleParts(full, { hasBan = false } = {}) {
  const parts = [];
  const seen = new Set();
  const add = (p) => {
    const k = (p.code ?? p.text).toLowerCase();
    if (!p.text || seen.has(k)) return;
    seen.add(k);
    parts.push(p);
  };
  for (const c of partCodes(full)) add({ text: '`' + c + '`', code: c });
  // Codes given as examples of something wider ("nested service yields such as `x`", "other web
  // servers (`y`, etc.)"): the wider thing is a part, and a check made from the example doesn't cover it.
  const exampleParts = (tail, codes, clause) => {
    if (!codes.length) return;
    const ex = tail.search(EXAMPLE_MARK);
    const first = tail.indexOf('`');
    if (ex !== -1 && ex < first) {
      const wider = tail.slice(0, ex).replace(/[\s,(]+$/, '');
      const at = clause.indexOf(wider);
      if (wider.split(/\s+/).filter((w) => w.length >= 4 && !PART_STOP.has(w.toLowerCase())).length) add({ text: shortText(at !== -1 ? clause.slice(0, at + wider.length) : wider), clause: true, core: wider, example: true });
    }
    if (/`[^`]*`\)?\s*,?\s*(?:and\s+so\s+on|etc)\b/i.test(tail)) add({ text: `whatever "etc." stands for after ${codes.map((c) => '`' + c + '`').join(', ')}`, open: true });
  };
  // the other side of an alternative ("use X rather than Y", "prefer X over Y", "types over interfaces"): Y is banned too
  const otherSide = (clause, y) => {
    let t = y.replace(/\([^)]*\)?/g, ' ');
    // up to the end of the sentence, a reason or condition, or the next "and `x` instead of" pair
    const end = maskCode(t).search(new RegExp(`[.;:](?:\\s|$)|${BAN_END.source}|\\s(?:${QUALIFIER.source.slice(4, -3)})\\b|,\\s*(?:and\\s+)?(?=[^,]*\\b(?:instead\\s+of|rather\\s+than)\\b)`, 'i'));
    if (end > 0) t = t.slice(0, end);
    t = t.replace(/[\s,]+$/, '').trim();
    const codes = codeSpans(t);
    for (const c of codes) add({ text: '`' + c + '`', code: c });
    if (codes.length) exampleParts(t, codes, clause);
    else if (t && /[a-z]{3}/i.test(t)) add({ text: shortText(clause.replace(/\([^)]*\)?/g, ' ')), code: null, core: t });
  };
  for (const clause of directiveClauses(full)) {
    const lead = clause.replace(/^(?:\w+(?:\s+\w+){0,3}:\s+)/, '');
    // "Name things for what they mean, not how they are built: `A`, not `B`": the codes illustrate the instruction before the colon
    // ... and "Describe what the code does (e.g. `fix: x`, not `fix: y`)": the codes in the parentheses are examples
    const colon = clause.match(/^([^`:]+?):\s+(?=[^`]*`)/);
    const paren = lead.match(/^([^`(]+?)\s*\(\s*(?:e\.g\.?|for\s+example|such\s+as)[,\s][^)]*`/i);
    const principle = colon && colon[1].trim().split(/\s+/).length >= 5 ? colon[1] : paren && paren[1].trim().split(/\s+/).length >= 3 ? paren[1] : null;
    const pText = principle ? principle.replace(LEADING_CLAUSE, '').trim() : '';
    if (principle && (IMPERATIVE_START.test(pText) || MORE_IMPERATIVES.test(pText) || DIRECTIVE_NEG.test(pText) || POSITIVE_DIRECTIVE.test(pText))) add({ text: shortText(principle), clause: true, core: principle, example: true });
    let neg = clause.match(DIRECTIVE_NEG);
    // "it never boards", "which must not ...": describes something, doesn't tell the agent anything
    if (neg && /\b(?:it|this|that|which|they|he|she|there)\s+(?:will\s+|would\s+|can\s+|could\s+)?$/i.test(clause.slice(0, neg.index))) neg = null;
    if (!neg) {
      const no = lead.match(/^no\b(?!-)/i);
      if (no) neg = { index: clause.length - lead.length, 0: no[0] };
    }
    if (!neg) {
      const contrast = clause.match(/,\s*not\s+(?=`)/i);
      if (contrast) neg = { index: contrast.index, 0: contrast[0] };
    }
    if (neg) {
      let tail = clause
        .slice(neg.index + neg[0].length)
        .replace(/^\s*\w+:\s*/, '')
        .replace(/^\s*(?:ever\s+|directly\s+|manually\s+|be\s+)*(?:using|use|adding|add|writing|write|introducing|introduce|leaving|leave|running|run|calling|call|invoking|invoke|creating|create)\s+/i, '');
      const end = maskCode(tail).slice(1).search(BAN_END);
      if (end !== -1) tail = tail.slice(0, end + 1);
      const codes = codeSpans(tail);
      for (const c of codes) add({ text: '`' + c + '`', code: c });
      exampleParts(tail, codes, clause);
      const items = listItems(tail)
        .map((x) => x.replace(/^["'“‘]+|["'”’]+$/g, '').replace(/[()]/g, '').trim())
        .filter((x) => x && !x.includes('`') && /^[a-z]/i.test(x) && !QUALIFIER.test(x) && !/\betc\b|\be\.g\b|\bi\.e\b/i.test(x));
      if (items.length >= 2 || (items.length === 1 && codes.length)) for (const x of items) add({ text: x, code: null });
      else if (!codes.length) {
        // one instruction in words ("avoid editing them"): its verb says what kind of check covers it
        const verb = (tail.trim().match(/^[a-z-]+/i) || [''])[0];
        const at = clause.indexOf(tail.trim());
        const said = `${clause.slice(0, neg.index + neg[0].length)} ${tail.trim()}`;
        add({ text: shortText(at !== -1 ? clause.slice(0, at + tail.trim().length) : said), clause: true, verb, core: shortText(said) });
      }
      continue;
    }
    const bare = lead.replace(LEADING_CLAUSE, '').replace(/^(?:on|in|during|with|without|at)\b[^,]{0,80},\s*/i, '');
    const imperative = IMPERATIVE_START.test(bare) || MORE_IMPERATIVES.test(bare);
    const directive = imperative || POSITIVE_DIRECTIVE.test(clause);
    const alts = directive ? [...clause.matchAll(/\b(?:instead\s+of|rather\s+than)\s+/gi)] : [];
    const over = bare.match(TERSE_OVER);
    for (const m of alts) otherSide(clause, clause.slice(m.index + m[0].length));
    if (!alts.length && over && (over[1] || !imperative)) otherSide(clause, over[3]);
    if (!(imperative || POSITIVE_DIRECTIVE.test(clause))) continue;
    // "use `anyio`, not ..." / "prefer `type`": the alternative to a ban
    if (hasBan && (/^(?:use|prefer|instead|try)\b/i.test(lead.replace(LEADING_CLAUSE, '')) || /\b(?:instead|rather\s+than|over)\b/i.test(clause))) {
      // ... unless it asks for more than the thing to use instead ("Use keyword-only `session` parameters")
      const obj = bare.match(/^use\s+(.+)$/i);
      if (obj && !/\b(?:instead|rather\s+than|over)\b/i.test(clause)) {
        let o = obj[1];
        const stop = maskCode(o).slice(1).search(new RegExp(`${DO_END.source}|\\s(?:${QUALIFIER.source.slice(4, -3)})\\b|[.;:,]`, 'i'));
        if (stop !== -1) o = o.slice(0, stop + 1);
        // only a code with words that ask for more ("keyword-only `session` parameters"); a name or a
        // list of choices ("pnpm", "proper types or `unknown`") is the thing to use instead
        const words = !o.includes('`') || /\s(?:or|and)\s/i.test(maskCode(o)) ? [] : o
          .replace(/`[^`]*`/g, ' ')
          .toLowerCase()
          .split(/[^a-z0-9_-]+/)
          .filter((w) => w.length >= 4 && !PART_STOP.has(w) && !GENERIC_NOUN.test(w));
        if (words.length) add({ text: shortText(clause), clause: true, core: words.join(' ') });
      }
      continue;
    }
    // codes in "(or `x`)" and "(e.g. `x`)" are alternatives and examples; after "so"/"because" a reason
    let head = clause.replace(/\((?:or|e\.g\.|i\.e\.|for\s+example|such\s+as)\b[^)]*\)/gi, '');
    const cut = head.slice(1).search(DO_END);
    if (cut !== -1) head = head.slice(0, cut + 1);
    const codes = codeSpans(head);
    if (codes.length) for (const c of codes) add({ text: '`' + c + '`', code: c, required: true });
    // what the instruction is about, without its condition and leading verb ("When adding X, add meaningful tests" -> meaningful tests)
    else add({ text: shortText(head), clause: true, core: head.replace(/^(?:\w+(?:\s+\w+){0,3}:\s+)/, '').replace(LEADING_CLAUSE, '').replace(/^(?:always\s+|please\s+)?[a-z-]+\s+/i, '') });
  }
  // a code span left open at the end of a truncated rule ("and no `INSERT ...")
  const ticks = full.match(/`/g) || [];
  if (ticks.length % 2 === 1) {
    const c = full.slice(full.lastIndexOf('`') + 1).trim();
    if (c) add({ text: '`' + c + '`', code: c });
  }
  // a rule about what goes in commits that also names PRs or issues: places a commit check never looks
  if (/\bcommit(?:s|\s+messages?)?\b/i.test(full)) {
    for (const m of full.matchAll(/\b(?:PR|pull[- ]request)\s+(?:titles?|descriptions?|bod(?:y|ies)|comments?)|\b(?:PRs|pull\s+requests)\b|\bissues\b|\breview\s+comments?\b|\bagent\s+output\b/gi)) {
      add({ text: m[0], code: null });
    }
  }
  return parts;
}

// What a check is about, as text a part's words can be matched against: its values (not its keys,
// so "command" in forbid_command doesn't count), with words for built-in bans and known patterns.
const BAN_WORDS = {
  'force-push': 'git push --force force push force-push mirror',
  'rm-rf': 'rm -rf recursive',
  'reset-hard': 'git reset --hard hard reset',
  'skip-hooks': '--no-verify no-verify skip hooks bypass hooks hookspath verify',
};
function checkText(check) {
  const vals = [];
  const walk = (v) => {
    if (v == null) return;
    if (Array.isArray(v)) v.forEach(walk);
    else if (typeof v === 'object') Object.entries(v).forEach(([k, x]) => k !== 'type' && k !== 'level' && k !== 'flags' && walk(x));
    else vals.push(String(v));
  };
  walk(check);
  let text = vals.join(' ').toLowerCase();
  for (const h of HEADS) text = text.split(h.toLowerCase()).join(' ');
  text = text.replace(/\\s\+|\\s\*|\\b|\(\?:|\\/g, ' ');
  for (const b of [].concat(check.builtin || [])) text += ' ' + (BAN_WORDS[b] || b);
  if (check.pattern === EMOJI_PATTERN) text += ' emoji emojis';
  if (check.forbid === AI_ATTRIBUTION || /co-authored-by/i.test(check.forbid || '')) text += ' co-authored-by attribution';
  if (check.pattern === MOCK_PATTERN) text += ' mock mocks mocking';
  if (check.pattern === COMMENT_LINE) text += ' comment comments';
  if (check.pattern === SECRET_PATTERN) text += ' secret secrets credentials token tokens api keys';
  if (check.type === 'commit_message') text += ' commit commits commit message';
  return text;
}

/** Does `check` cover one of a rule's parts? */
export function coversPart(check, part) {
  if (part.open) return false;
  if (part.code) return coversCode(check, part.code);
  // the wider thing an example stands for: a pattern made from the example doesn't name it
  if (part.example) check = Object.fromEntries(Object.entries(check).filter(([k]) => !['pattern', 'forbid', 'require', 'command'].includes(k)));
  // a single verb ("squash", "edit") is covered when the check bans that action
  const one = part.clause ? part.verb || '' : part.text.trim();
  if (one && !/\s/.test(one) && VERBS_BY_TYPE[check.type] && VERBS_BY_TYPE[check.type].test(one)) {
    // a verb alone is covered by its kind of check; a clause also needs its object in the check, or a pronoun
    if (!part.clause) return true;
    const rest = part.text.toLowerCase().split(/[^a-z0-9_-]+/).filter((w) => w.length >= 4 && !PART_STOP.has(w) && w !== one.toLowerCase());
    if (!rest.length || rest.some((w) => checkText(check).includes(w.replace(/(?:es|s)$/, '')))) return true;
  }
  const text = checkText(check);
  const words = (part.core || part.text)
    .toLowerCase()
    .split(/[^a-z0-9_-]+/)
    .filter((w) => w.length >= 4 && !PART_STOP.has(w));
  if (!words.length) {
    // a short item ("PRs") has to appear as a word
    const short = part.text.toLowerCase().split(/[^a-z0-9_-]+/).filter((w) => w.length >= 2 && !['a', 'an', 'the', 'or', 'and', 'to', 'of'].includes(w));
    return short.length ? short.some((w) => new RegExp(`\\b${escapeRegex(w.replace(/s$/, ''))}`).test(text)) : !part.clause;
  }
  const stem = (w) => (w.length > 5 ? w.replace(/(?:ers|er|ing|ed|es|s)$/, '').replace(/([b-df-hj-np-tv-z])\1$/, '$1') : w.replace(/(?:es|s)$/, ''));
  const hit = (w) => text.includes(stem(w)) || text.includes(w.replace(/-/g, ' ')) || text.includes(w.replace(/-/g, ''));
  // a clause needs one of its words in the check; a list item names one thing, so at least half of its words
  // a clause is covered when the check names what it is about (one of its first two words) or two of its words
  if (part.clause) return words.slice(0, 2).some(hit) || words.filter(hit).length >= 2;
  return words.filter(hit).length * 2 >= words.length;
}

// Secrets are matched by known token formats only; say so on every secrets check.
const SECRETS_NOTE = 'secrets that are not in a known token format (passwords, most API keys); only AWS, GitHub, Slack, Anthropic, OpenAI and Google keys and private-key blocks are matched';

/** What a check made from `full` doesn't cover: the parts no check covers, and the ones siblings do. */
export function notCheckedFor(check, full, siblings = []) {
  const ban = ['forbid_command', 'forbid_pattern', 'protect_path', 'commit_message'].includes(check.type) && !check.require;
  const parts = ruleParts(full, { hasBan: ban || siblings.some((s) => ['forbid_command', 'forbid_pattern', 'protect_path'].includes(s.check.type)) });
  const missing = [];
  if (check.pattern === SECRET_PATTERN) missing.push(SECRETS_NOTE);
  for (const part of parts) {
    if (coversPart(check, part)) continue;
    const other = siblings.find((o) => o.check !== check && coversPart(o.check, part));
    missing.push(other ? `${part.text} (checked by ${other.id})` : part.text);
  }
  if (!missing.length) return undefined;
  // a long rule can have many parts; list the first few
  const MAX = 6;
  return missing.length > MAX ? `${missing.slice(0, MAX).join(', ')}, and ${missing.length - MAX} more part${missing.length - MAX === 1 ? '' : 's'} of the rule` : missing.join(', ');
}

// One sentence that forbids two things ("Don't use `yarn` or `pnpm`") becomes one rule.
function mergeChecks(checks) {
  const out = [];
  for (const c of checks) {
    const t = c.check.type;
    const prev = out.find((o) => o.check.type === t && ['forbid_command', 'forbid_pattern', 'protect_path'].includes(t) && o.check.level === c.check.level && !o.check.flags && !c.check.flags && !!o.check.only_new_files === !!c.check.only_new_files && !o.check.outside && !c.check.outside);
    if (!prev) {
      out.push({ ...c, check: { ...c.check } });
      continue;
    }
    prev.id = `${prev.id}-${c.id.replace(/^(no|protect)-/, '')}`;
    if (t === 'protect_path') prev.check.paths = [...new Set([...prev.check.paths, ...c.check.paths])];
    else if (t === 'forbid_command') {
      // built-in bans and regexes side by side: the check matches if either does
      const b = [...new Set([...[].concat(prev.check.builtin || []), ...[].concat(c.check.builtin || [])])];
      const pats = [prev.check.pattern, c.check.pattern].filter(Boolean);
      delete prev.check.builtin;
      delete prev.check.pattern;
      if (b.length) prev.check.builtin = b.length === 1 ? b[0] : b;
      if (pats.length) prev.check.pattern = pats.length === 1 ? pats[0] : `(?:${pats[0]})|(?:${pats[1]})`;
    } else prev.check.pattern = `(?:${prev.check.pattern})|(?:${c.check.pattern})`;
    if (t === 'forbid_pattern') prev.check.paths = [...new Set([...prev.check.paths, ...c.check.paths])];
    if (t === 'forbid_pattern' && (prev.check.exclude || c.check.exclude)) prev.check.exclude = (prev.check.exclude || []).filter((g) => (c.check.exclude || []).includes(g));
  }
  return out;
}

function codeCheck(code, text) {
  const known = KNOWN_CODE.find((k) => k.test(code));
  const tests = /\b(production|src|source|library)\s+code\b|\boutside\s+(?:of\s+)?tests?\b|\bexcept\s+in\s+tests?\b/i.test(text);
  if (known) {
    return {
      id: known.id || `no-${slug(code)}`,
      check: {
        type: 'forbid_pattern',
        pattern: known.literal ? escapeRegex(code) : known.pattern,
        paths: scoped(langGlobs(text) && known.paths === SOURCE_GLOBS ? langGlobs(text) : known.paths, scopePrefix(text)),
        ...(tests ? { exclude: TEST_EXCLUDES } : {}),
      },
    };
  }
  // `fn()` and `fn(...)` name a call, not a call with no arguments; "..." stands for anything
  const lit = code.replace(/\((?:\.\.\.|…)?\)\s*$/, '(');
  let pattern = escapeRegex(lit)
    .replace(/\\\((?:\\\.\\\.\\\.|…)\\\)/g, String.raw`\([^)]*\)`)
    .replace(/\\\.\\\.\\\.|…/g, '.*?');
  if (/^[A-Za-z_$]/.test(lit)) pattern = String.raw`\b` + pattern;
  if (/[A-Za-z0-9_$]$/.test(lit)) pattern += String.raw`\b`;
  return {
    id: `no-${slug(code)}`,
    check: { type: 'forbid_pattern', pattern, paths: scoped(langGlobs(text) || SOURCE_GLOBS, scopePrefix(text)), ...(tests ? { exclude: TEST_EXCLUDES } : {}) },
  };
}

function checkKey(check) {
  return JSON.stringify([check.type, check.pattern || check.require || check.forbid || '', check.paths || check.with || [], check.when_changed || [], check.max || 0, check.builtin || null, check.outside || null]);
}

/**
 * Extract rules from instruction files.
 * files: [{ name, text }]; root: repo root (for package.json script lookup)
 * returns { rules: [{ id, rule, source, check } | { id, rule, source, manual }], perFile: { name: { rules, duplicates } } }
 */
export function extractRules(files, root = process.cwd()) {
  const project = projectCommands(root);
  const rules = [];
  const byKey = new Map();
  const manualByText = new Map();
  const ids = new Set();
  const perFile = {};
  const skipped = [];
  const uniqueId = (base) => {
    let id = base;
    let n = 2;
    while (ids.has(id)) id = `${base}-${n++}`;
    ids.add(id);
    return id;
  };
  for (const f of files) {
    perFile[f.name] = { rules: 0, duplicates: 0 };
    for (const unit of markdownUnits(f.text)) {
      const res = classify(unit, project);
      if (!res) {
        skipped.push({ source: `${f.name}:${unit.line}`, text: stripMd(unit.text) });
        continue;
      }
      perFile[f.name].rules += 1;
      const source = `${f.name}:${unit.line}`;
      if (res.manual) {
        const key = res.rule.text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        if (manualByText.has(key)) {
          manualByText.get(key).source += `, ${source}`;
          perFile[f.name].duplicates += 1;
          continue;
        }
        const r = { id: uniqueId(slug(res.rule.text.split(/\s+/).slice(0, 6).join(' '), 30)), rule: res.rule.text, source, manual: res.manual };
        manualByText.set(key, r);
        rules.push(r);
        continue;
      }
      // drop checks another file already produced (crediting this source), then merge the rest
      const fresh = [];
      for (const c of res.checks) {
        const existing = byKey.get(checkKey(c.check));
        if (existing) {
          if (!existing.source.includes(source)) existing.source += `, ${source}`;
        } else fresh.push(c);
      }
      const allDup = fresh.length === 0;
      const made = [];
      for (const c of mergeChecks(fresh)) {
        const r = { id: uniqueId(c.id), rule: res.rule.text, source, check: { ...c.check } };
        byKey.set(checkKey(c.check), r);
        rules.push(r);
        made.push(r);
      }
      // parts of the rule a check doesn't cover are listed, so `check` says PARTIAL instead of PASS
      const siblings = [...made, ...res.checks.map((c) => byKey.get(checkKey(c.check))).filter((r) => r && !made.includes(r))];
      for (const r of made) {
        const nc = notCheckedFor(r.check, res.full, siblings.filter((o) => o !== r));
        if (nc) r.not_checked = nc;
      }
      if (allDup) perFile[f.name].duplicates += 1;
    }
  }
  return { rules, perFile, project, skipped };
}

export function findInstructionFiles(root) {
  const found = [];
  for (const name of INSTRUCTION_FILES) {
    const p = join(root, name);
    if (existsSync(p)) found.push({ name, text: readFileSync(p, 'utf8') });
  }
  const rulesDir = join(root, '.claude', 'rules');
  if (existsSync(rulesDir)) {
    for (const name of readdirSync(rulesDir).sort()) {
      if (name.endsWith('.md')) found.push({ name: `.claude/rules/${name}`, text: readFileSync(join(rulesDir, name), 'utf8') });
    }
  }
  return found;
}
