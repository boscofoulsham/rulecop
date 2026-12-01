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
];

const NEGATION = /\b(never|don'?t|do\s+not|must\s+not|mustn'?t|should\s+not|shouldn'?t|cannot|can'?t|avoid|no|not\s+allowed|forbidden|prohibited|banned|not\s+permitted|off[- ]limits|under\s+no\s+circumstances|refrain\s+from|stop)\b/i;
const DIRECTIVE = /\b(always|never|must|should|make\s+sure|ensure|prefer|only|required?|need\s+to|remember\s+to|be\s+sure\s+to|don'?t|do\s+not|avoid|forbidden)\b/i;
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
        units.push({ text: part, line: cur.lines[Math.min(lineIdx, cur.lines.length - 1)].n, heading, parent: '' });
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
  const first = code.trim().split(/\s+/)[0];
  if (!first) return false;
  if (KNOWN_CLIS.has(first)) return true;
  if (/^\.{1,2}\/[\w.-]+\.(sh|py|js|mjs|ts)$/.test(first)) return true; // ./scripts/release.sh
  return false;
}

// Clauses of a sentence, so "Never use `any`; use `unknown`" only forbids `any`, and
// "Keep the `permissions:` block minimal, and never print tokens" forbids nothing.
const PREDICATE_NEG = /\b(banned|forbidden|prohibited|not\s+allowed|not\s+permitted|off[- ]limits|deprecated)\b/i;
const NON_USE_VERB = /\b(modify|modifying|mutate|mutating|change|changing|assign|assigning|reassign|override|overriding|rename|renaming|remove|removing|delete|deleting|set|setting|move|moving|skip|skipping|weaken|weakening|break|breaking)\b/i;

function clauses(text) {
  return text.split(/;|\.\s|\s[-–—]\s|,\s*(?:and\s+|but\s+|or\s+|so\s+)?(?=(?:use|prefer|instead|try|create|run|keep|never|don'?t|do\s+not|avoid)\b)|,\s*(?:and|but|so)\s+/i);
}

function negatedCodes(text, { strict = false } = {}) {
  const out = new Set();
  for (const clause of clauses(text)) {
    const neg = clause.match(NEGATION);
    if (!neg) continue;
    const predicate = PREDICATE_NEG.test(clause);
    const negEnd = neg.index + neg[0].length;
    for (const m of clause.matchAll(/`([^`]+)`/g)) {
      const code = m[1].trim();
      if (m.index < negEnd && !predicate) continue; // subject before "no ...": not what is forbidden
      if (strict && m.index >= negEnd && NON_USE_VERB.test(clause.slice(negEnd, m.index))) continue;
      out.add(code);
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

export function commandPattern(code) {
  const c = code.trim().replace(/\s+/g, ' ');
  if (/^git push\b/.test(c) && /\s(--force|-f)(\s|$)/.test(c)) return GIT_FORCE_PUSH;
  if (/^(sudo )?rm -(rf|fr|Rf|fR)\b/.test(c)) return RM_RF;
  const pm = c.match(PM_SCRIPT);
  if (pm && !['install', 'i', 'add', 'remove', 'publish', 'exec', 'dlx', 'x', 'ci', 'uninstall', 'link', 'init', 'create'].includes(pm[2])) {
    return String.raw`(?:^|[\s;&|(])(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?${escapeRegex(pm[2])}(?![\w:-])`;
  }
  const tokens = c.split(' ');
  const words = [];
  const flags = [];
  for (const t of tokens) {
    if (t.startsWith('-')) flags.push(t);
    else if (!flags.length) words.push(t);
    else flags.push(t); // positional after a flag: treat as must-appear token
  }
  let re = String.raw`(?:^|[\s;&|(\x60])` + words.map(escapeRegex).join(String.raw`\s+`) + String.raw`(?![\w-])`;
  for (const f of flags) re += String.raw`(?=[^;&|\n]*\s${escapeRegex(f)}(?![\w-]))`;
  return re;
}

// ---- project command inference ---------------------------------------------

export function projectCommands(root) {
  const out = {};
  const pkgPath = join(root, 'package.json');
  if (existsSync(pkgPath)) {
    let scripts = {};
    try {
      scripts = JSON.parse(readFileSync(pkgPath, 'utf8')).scripts || {};
    } catch {
      scripts = {};
    }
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

function classify(unit, project) {
  const plain = stripMd(unit.text);
  const context = stripMd([unit.parent, plain].filter(Boolean).join(' '));
  const headingNeg = NEGATION.test(unit.heading) && /\b(edit|touch|modify|change|commit|run|use|do)\b/i.test(unit.heading);
  const full = headingNeg ? `${unit.heading}: ${context}` : context;
  const codes = codeSpans(unit.text);
  const negated = NEGATION.test(full);
  const sentences = plain.split(/(?<=[.!?])\s+(?=[A-Z`])/).map((x) => x.replace(/^[A-Z][\w /&()-]{0,40}:\s+/, ''));
  const imperative = sentences.some((x) => IMPERATIVE_START.test(x) || IMPERATIVE_START.test(x.replace(LEADING_CLAUSE, '')));
  const directive = negated || DIRECTIVE.test(full) || imperative || (headingNeg && codes.length > 0);
  if (!directive) return null;
  const negCodes = negatedCodes(full);
  const negUseCodes = negatedCodes(full, { strict: true });

  const rule = { text: plain };
  const checks = [];

  // 1. "use X instead of Y": forbid Y
  const pref = full.match(/\b(?:use|prefer)\s+`?([\w@./:-]+(?: [\w@./:-]+)?)`?[^.]*?\b(?:instead\s+of|rather\s+than|over|not)\s+`?([\w@./:-]+(?: [\w@./:-]+)?)`?/i);
  if (pref) {
    const bad = pref[2].replace(/[.,;:]+$/, '');
    const extraBad = [...full.slice(pref.index + pref[0].length).matchAll(/^(?:\s*(?:,|or|and|nor)\s*`?([\w@./-]+)`?)/g)].map((m) => m[1]);
    for (const b of [bad, ...extraBad]) {
      if (KNOWN_CLIS.has(b.split(' ')[0])) {
        checks.push({ id: `no-${slug(b)}`, check: { type: 'forbid_command', pattern: commandPattern(b) } });
      } else if (/^[A-Za-z_$][\w$.]*$/.test(b) && codes.includes(b)) {
        checks.push(codeCheck(b, full));
      }
    }
    if (checks.length) return { rule, checks };
  }

  // 2. required commands: "run `npm test` before you finish", "never commit without running tests"
  const forbidsRunning = /\b(never|don'?t|do\s+not|must\s+not|should\s+not|avoid)\s+(?:ever\s+)?(?:run|execute|use)\b/i.test(full);
  const wantsRun = !forbidsRunning && REQUIRE_CMD_VERB.test(full) && (REQUIRE_CMD_CONTEXT.test(full) || /^\s*always\s+run\b/i.test(plain) || /\bmust\s+pass\b|\bpass(?:es)?\s+before\b/i.test(full));
  if (wantsRun) {
    const mustSucceed = /\bpass(?:es|ing)?\b|\bgreen\b|\bsucceed|\bclean\b|\bno\s+errors\b/i.test(full);
    // "(e.g., `npm run test`, `npm run lint`)" are examples, not requirements
    const reqText = full.replace(/\((?:e\.g\.|eg\b|for\s+example|i\.e\.|such\s+as)[^)]*\)/gi, '');
    const cmdCodes = codeSpans(reqText).filter((c) => isCommandLike(c));
    for (const c of cmdCodes) {
      const pm = c.trim().match(PM_SCRIPT);
      const id = pm ? `run-${slug(pm[2])}` : `run-${slug(c)}`;
      checks.push({ id, check: { type: 'require_command', pattern: commandPattern(c), label: c, must_succeed: mustSucceed } });
    }
    if (!cmdCodes.length) {
      for (const [key, re] of KEYWORD_COMMANDS) {
        if (!re.test(full)) continue;
        const pc = project[key];
        if (pc) checks.push({ id: `run-${key}`, check: { type: 'require_command', pattern: pc.pattern, label: pc.label, must_succeed: mustSucceed } });
        else return { rule, manual: `says to run the ${key} command, but rulecop couldn't find it (no package.json script, pytest, cargo, go or make target); add a require_command check by hand` };
      }
    }
    if (checks.length) return { rule, checks };
  }

  if (negated) {
    // 3. protected paths
    const pathCodes = codes.filter((c) => isPathLike(c, full) && !isCommandLike(c));
    const generatedHint = /\b(generated|auto-?generated|read-?only|vendored|do\s+not\s+edit|hands\s+off)\b/i.test(full);
    if (pathCodes.length && (PATH_VERB.test(full) || generatedHint || headingNeg)) {
      for (const p of pathCodes) checks.push({ id: `protect-${slug(p)}`, check: { type: 'protect_path', paths: pathGlobs(p) } });
      return { rule, checks };
    }
    if (!codes.length && PATH_VERB.test(full)) {
      const bare = [...full.matchAll(/(?:^|\s)((?:\.?[\w-]+\/)+[\w.*-]*)(?=[\s,.;:)]|$)/g)].map((m) => m[1].replace(/[.,;:]+$/, '')).filter((p) => p && !/^https?:/.test(p));
      if (bare.length) {
        for (const p of bare) checks.push({ id: `protect-${slug(p)}`, check: { type: 'protect_path', paths: pathGlobs(p) } });
        return { rule, checks };
      }
    }

    // 4. forbidden commands
    const cmdCodes = codes.filter((c) => isCommandLike(c) && negCodes.has(c));
    for (const c of cmdCodes) checks.push({ id: `no-${slug(c)}`, check: { type: 'forbid_command', pattern: commandPattern(c) } });
    for (const pc of PHRASE_COMMANDS) {
      if (cmdCodes.some((c) => pc.re.test(c))) continue; // already covered by the command in backticks
      if (pc.re.test(full) && !checks.some((x) => x.check.pattern === pc.pattern)) checks.push({ id: pc.id, check: { type: 'forbid_command', pattern: pc.pattern } });
    }
    if (checks.length) return { rule, checks };

    // 5. forbidden code patterns
    const codeCodes = codes.filter((c) => !isCommandLike(c) && !isPathLike(c, full) && negCodes.has(c) && (negUseCodes.has(c) || KNOWN_CODE.some((k) => k.test(c))));
    for (const c of codeCodes) checks.push(codeCheck(c, full));
    if (!codeCodes.length) {
      for (const pp of PHRASE_PATTERNS) if (pp.re.test(full)) checks.push(codeCheck(pp.code, full));
    }
    if (checks.length) return { rule, checks };
  } else {
    // 6. required code patterns: "every file must start with `// SPDX-License-Identifier: MIT`"
    const m = /\b(start|begin)s?\s+with|\binclude|\bcontain|\bhave\b/i.test(full) && /\b(must|always|should|every|each)\b/i.test(full);
    const codeCodes = codes.filter((c) => !isCommandLike(c) && !isPathLike(c, full));
    if (m && codeCodes.length) {
      const onlyNew = /\bnew\s+(?:source\s+)?files?\b/i.test(full);
      for (const c of codeCodes) {
        checks.push({
          id: `require-${slug(c)}`,
          check: { type: 'require_pattern', pattern: escapeRegex(c), paths: scoped(langGlobs(full) || SOURCE_GLOBS, scopePrefix(full)), ...(onlyNew ? { only_new_files: true } : {}) },
        });
      }
      return { rule, checks };
    }
  }

  // 7. manual
  let reason = 'no command, file path or code pattern in it that rulecop can check; needs human judgement';
  if (codes.length) reason = `mentions ${codes.map((c) => '`' + c + '`').join(', ')} but rulecop couldn't tell whether to forbid or require it; add a check by hand if it matters`;
  else if (/\bcomments?\b/i.test(full)) reason = 'about comments or style; needs human judgement';
  else if (/\b(ask|tell|explain|confirm|respond|reply|answer)\b/i.test(full)) reason = 'about how the agent talks to you, not something visible in the diff or commands';
  return { rule, manual: reason };
}

// One sentence that forbids two things ("Don't use `yarn` or `pnpm`") becomes one rule.
function mergeChecks(checks) {
  const out = [];
  for (const c of checks) {
    const t = c.check.type;
    const prev = out.find((o) => o.check.type === t && ['forbid_command', 'forbid_pattern', 'protect_path'].includes(t));
    if (!prev) {
      out.push({ ...c, check: { ...c.check } });
      continue;
    }
    prev.id = `${prev.id}-${c.id.replace(/^(no|protect)-/, '')}`;
    if (t === 'protect_path') prev.check.paths = [...new Set([...prev.check.paths, ...c.check.paths])];
    else prev.check.pattern = `(?:${prev.check.pattern})|(?:${c.check.pattern})`;
    if (t === 'forbid_pattern') prev.check.paths = [...new Set([...prev.check.paths, ...c.check.paths])];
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
  let pattern = escapeRegex(code);
  if (/^[A-Za-z_$]/.test(code)) pattern = String.raw`\b` + pattern;
  if (/[A-Za-z0-9_$]$/.test(code)) pattern += String.raw`\b`;
  return {
    id: `no-${slug(code)}`,
    check: { type: 'forbid_pattern', pattern, paths: scoped(langGlobs(text) || SOURCE_GLOBS, scopePrefix(text)), ...(tests ? { exclude: TEST_EXCLUDES } : {}) },
  };
}

function checkKey(check) {
  return JSON.stringify([check.type, check.pattern || '', check.paths || []]);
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
