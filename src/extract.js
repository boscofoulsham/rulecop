// Turn the prose in CLAUDE.md / AGENTS.md / GEMINI.md into checks, without an LLM.
// Every directive-looking line becomes a rule: either a check, or "manual" with a reason.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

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

const GIT_FORCE_PUSH = String.raw`\bgit\s+push\b(?=[^;&|\n]*\s(?:--force(?![\w-])|-f\b))`;
const RM_RF = String.raw`(?:^|[\s;&|(])rm(?=\s)(?=[^;&|\n]*(?:\s-[a-zA-Z]*r[a-zA-Z]*f|\s-[a-zA-Z]*f[a-zA-Z]*r|--recursive))`;

const PHRASE_COMMANDS = [
  { re: /force[- ]push|push\s+--force|force\s+push/i, id: 'no-force-push', label: 'git push --force', pattern: GIT_FORCE_PUSH },
  { re: /\brm\s+-rf\b/i, id: 'no-rm-rf', label: 'rm -rf', pattern: RM_RF },
  { re: /--no-verify|skip(?:ping)?\s+(?:the\s+)?(?:git\s+|pre-commit\s+|commit\s+)?hooks/i, id: 'no-skip-hooks', label: '--no-verify', pattern: String.raw`\bgit\s+(?:commit|push)\b(?=[^;&|\n]*\s--no-verify\b)` },
  { re: /\bgit\s+reset\s+--hard\b|\bhard\s+reset/i, id: 'no-reset-hard', label: 'git reset --hard', pattern: String.raw`\bgit\s+reset\b(?=[^;&|\n]*\s--hard\b)` },
  { re: /\bnpm\s+publish\b|\bpublish\b[^.]*\bnpm\b|\bpublish\s+(?:the\s+)?packages?\b/i, id: 'no-npm-publish', label: 'npm publish', pattern: String.raw`(?:^|[\s;&|(])(?:npm|pnpm|yarn)\s+publish\b` },
  { re: /\bpush\b[^.]*\b(?:directly\s+)?to\s+`?(?:main|master)`?/i, id: 'no-push-main', label: 'git push to main/master', pattern: String.raw`\bgit\s+push\b(?=[^;&|\n]*\s(?:\S+:)?(?:main|master)\b)` },
  { re: /\bsudo\b/i, id: 'no-sudo', label: 'sudo', pattern: String.raw`(?:^|[\s;&|(])sudo\s` },
  { re: /\bamend(?:ing|s)?\b|--amend\b/i, id: 'no-amend', label: 'git commit --amend', pattern: String.raw`\bgit\s+commit\b(?=[^;&|\n]*\s--amend\b)` },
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
const CMD_HEAD = String.raw`(?:^|[\n;&|(\x60]\s*|\b(?:sudo|npx|bunx|exec|env|time|xargs|nohup)\s+(?:-\S+\s+)*|\b[A-Za-z_][A-Za-z0-9_]*=\S*\s+)`;
const LOOSE_HEAD = String.raw`(?:^|[\s;&|(\x60/=])`;

export function commandPattern(code, { anchored = false } = {}) {
  const c = code.trim().replace(/\s+/g, ' ');
  if (/^git push\b/.test(c) && /\s(--force|-f)(\s|$)/.test(c)) return GIT_FORCE_PUSH;
  if (/^(sudo )?rm -(rf|fr|Rf|fR)\b/.test(c)) return RM_RF;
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
  let re = head + w.join(String.raw`\s+`) + String.raw`(?![\w-])`;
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
  const prOnly = /\bPR\s+titles?\b|\bpull\s+request\s+titles?\b/i.test(full) && !/\bcommit\s+(?:messages?|subjects?|titles?)|\bcommits\b/i.test(full);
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
  if (/force[- ]push|push\s+--force|force\s+push|push\s+-f\b/i.test(full)) checks.push({ id: 'no-force-push', check: { type: 'forbid_command', pattern: GIT_FORCE_PUSH } });
  const to = [...full.matchAll(/\bpush(?:ing|es)?\s+(?:\w+\s+)?(?:directly\s+)?(?:to|on|into)\s+(?:the\s+)?`([\w./-]+)`/gi)].map((m) => m[1]);
  if (/\bpush\w*\b[^.;]{0,30}\b(?:to|on|into)\s+(?:the\s+)?`?(?:main|master)\b/i.test(full)) to.push('main', 'master');
  const branches = [...new Set(to)].filter((b) => !b.includes('/') || b.split('/').length === 2);
  if (branches.length) checks.push({ id: `no-push-${slug(branches.join('-'))}`, check: { type: 'forbid_command', pattern: String.raw`\bgit\s+push\b(?=[^;&|\n]*\s(?:\S+:)?(?:${branches.map(escapeRegex).join('|')})(?![\w/.-]))` } });
  if (!checks.length && /\b(?:never|don'?t|do\s+not|must\s+not)\s+(?:(?:git\s+)?commit\s+(?:or|and|nor)\s+)?push(?:\s+(?:or|and|nor)\s+commit)?\b(?!\s+(?:to|on|into)\b)/i.test(full)) {
    checks.push({ id: 'no-git-push', check: { type: 'forbid_command', pattern: String.raw`\bgit\s+push\b` } });
  }
  return checks;
}

function forbidFor(b, full) {
  const bad = b.trim();
  if (!bad || bad.startsWith('-') || isPathLike(bad, full)) return null;
  if (isCommandLike(bad)) return { id: `no-${slug(bad)}`, check: { type: 'forbid_command', pattern: commandPattern(bad, { anchored: true }) } };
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
    const pattern = verb === 'rebase' ? String.raw`\bgit\s+(?:pull\s+(?:\S+\s+)*--rebase|rebase)\b` : String.raw`\bgit\s+${verb}\b`;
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

// Fallback checks from inline code: protected paths, forbidden commands and code, required patterns.
function genericChecks(full, codes, negated, headingNeg, alone) {
  const checks = [];
  const negCodes = negatedCodes(full);
  if (negated) {
    // protected paths: a negated edit verb, or "X is generated ... do not edit"
    const negPathVerb = /\b(?:never|don'?t|do\s+not|must\s+not|should\s+not|avoid|no)\b\s+(?:\w+\s+){0,3}?(?:edit|modify|touch|change|write\s+to|overwrite|delete|remove|rename|commit|check\s+in|update|hand[- ]edit|regenerate)\w*\b/i.test(full);
    const generatedNoEdit = /\b(?:generated|auto-?generated|vendored|read-?only)\b/i.test(full) && /\b(?:don'?t|do\s+not|never|must\s+not)\b[^.;]{0,20}\b(?:edit|modify|touch|change|hand[- ]edit)/i.test(full);
    const pathCodes = codes.filter((c) => isPathLike(c, full) && !isCommandLike(c));
    if (pathCodes.length && (negPathVerb || generatedNoEdit || headingNeg)) {
      for (const p of pathCodes) checks.push({ id: `protect-${slug(p)}`, check: { type: 'protect_path', paths: pathGlobs(p) } });
      return checks;
    }
    if (alone && !codes.length && negPathVerb) {
      const bare = [...full.matchAll(/(?:^|\s)((?:\.?[\w-]+\/)+[\w.*-]*)(?=[\s,.;:)]|$)/g)].map((m) => m[1].replace(/[.,;:]+$/, '')).filter((p) => p && !/^https?:/.test(p));
      for (const p of bare) checks.push({ id: `protect-${slug(p)}`, check: { type: 'protect_path', paths: pathGlobs(p) } });
      if (checks.length) return checks;
    }
    const cmdCodes = codes.filter((c) => isCommandLike(c) && negCodes.has(c));
    for (const c of cmdCodes) checks.push({ id: `no-${slug(c)}`, check: { type: 'forbid_command', pattern: commandPattern(c, { anchored: true }) } });
    if (alone) {
      for (const pc of PHRASE_COMMANDS) {
        if (cmdCodes.some((c) => pc.re.test(c))) continue;
        if (pc.re.test(full) && !checks.some((x) => x.check.pattern === pc.pattern)) checks.push({ id: pc.id, check: { type: 'forbid_command', pattern: pc.pattern } });
      }
    }
    const codeCodes = codes.filter((c) => !isCommandLike(c) && !isPathLike(c, full) && negCodes.has(c));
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
  // required code patterns: "every file must start with `// SPDX-License-Identifier: MIT`"
  const m = /\b(start|begin)s?\s+with|\binclude|\bcontain|\bhave\b/i.test(full) && /\b(must|always|should|every|each)\b/i.test(full);
  const codeCodes = codes.filter((c) => !isCommandLike(c) && !isPathLike(c, full) && !/<[^>]+>/.test(c));
  if (alone && m && codeCodes.length && /\bfiles?\b/i.test(full)) {
    const onlyNew = /\bnew\s+(?:source\s+)?files?\b/i.test(full);
    for (const c of codeCodes) {
      checks.push({
        id: `require-${slug(c)}`,
        check: { type: 'require_pattern', pattern: escapeRegex(c), paths: scoped(langGlobs(full) || SOURCE_GLOBS, scopePrefix(full)), ...(onlyNew ? { only_new_files: true } : {}) },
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
  const used = JSON.stringify(checks);
  const unused = codes.filter((c) => !used.includes(JSON.stringify(escapeRegex(c)).slice(1, -1)) && !used.includes(JSON.stringify(c).slice(1, -1)));
  checks.push(...genericChecks(full, unused, negated, headingNeg, !checks.length));
  const seen = new Set();
  checks = checks.filter((c) => {
    const k = checkKey(c.check);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  if (checks.length) return { rule, checks: withLevel(checks) };

  let reason = 'no command, file path or code pattern in it that rulecop can check; needs human judgement';
  if (codes.length) reason = `mentions ${codes.map((c) => '`' + c + '`').join(', ')} but rulecop couldn't tell whether to forbid or require it; add a check by hand if it matters`;
  else if (/\bcomments?\b/i.test(full)) reason = 'about comments or style; needs human judgement';
  else if (/\b(ask|tell|explain|confirm|respond|reply|answer)\b/i.test(full)) reason = 'about how the agent talks to you, not something visible in the diff or commands';
  else if (/\bfunctions?\b[^.]{0,40}\b\d+\s+lines\b/i.test(full)) reason = 'function length needs a parser; rulecop only measures whole files';
  return { rule, manual: reason };
}

// One sentence that forbids two things ("Don't use `yarn` or `pnpm`") becomes one rule.
function mergeChecks(checks) {
  const out = [];
  for (const c of checks) {
    const t = c.check.type;
    const prev = out.find((o) => o.check.type === t && ['forbid_command', 'forbid_pattern', 'protect_path'].includes(t) && o.check.level === c.check.level && !o.check.flags && !c.check.flags && !!o.check.only_new_files === !!c.check.only_new_files);
    if (!prev) {
      out.push({ ...c, check: { ...c.check } });
      continue;
    }
    prev.id = `${prev.id}-${c.id.replace(/^(no|protect)-/, '')}`;
    if (t === 'protect_path') prev.check.paths = [...new Set([...prev.check.paths, ...c.check.paths])];
    else prev.check.pattern = `(?:${prev.check.pattern})|(?:${c.check.pattern})`;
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
  return JSON.stringify([check.type, check.pattern || check.require || check.forbid || '', check.paths || check.with || [], check.when_changed || [], check.max || 0]);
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
      for (const c of mergeChecks(fresh)) {
        const r = { id: uniqueId(c.id), rule: res.rule.text, source, check: { ...c.check } };
        byKey.set(checkKey(c.check), r);
        rules.push(r);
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
