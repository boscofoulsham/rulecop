#!/usr/bin/env node
// Measure how much of real-world agent instruction files rulecop can turn into checks.
//
//   node scripts/corpus.js fetch            download corpus/manifest.json entries into .corpus-cache/
//   node scripts/corpus.js measure [--csv f] heuristic coverage over the cached corpus
//   node scripts/corpus.js eval [--holdout|--test]  score against a hand-labelled sample in corpus/
//                                            (or the held-out one in corpus/holdout.json)
//   node scripts/corpus.js eval-llm [--holdout|--test]  score `init --llm` proposals (uses --llm backends)
//   node scripts/corpus.js build <list>     (maintainers) rebuild the manifest from "owner/repo FILE" lines
//
// The files belong to their repos and are not committed here; the manifest records the URL,
// the sha256 of what was measured, and the fetch date, so a number in the README can be re-checked.
// A file whose hash changed upstream is reported, and measured as it is now.

import { readFileSync, writeFileSync, mkdirSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { extractRules } from '../src/extract.js';
import { normalizeConfig } from '../src/config.js';
import { matchesAny } from '../src/glob.js';
import { commandMatches } from '../src/checks.js';
import { pickBackend, proposeChecks, describeBackend } from '../src/llm.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST = join(ROOT, 'corpus', 'manifest.json');
const CACHE = join(ROOT, '.corpus-cache');
const PROJECT_FILES = ['package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'Makefile'];

const sha = (s) => createHash('sha256').update(s).digest('hex');
const raw = (repo, file) => `https://raw.githubusercontent.com/${repo}/HEAD/${file}`;
const cachePath = (repo, file) => join(CACHE, repo.replace('/', '__'), file);

async function get(url) {
  const res = await fetch(url);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}

async function fetchAll(manifest) {
  let changed = 0;
  for (const e of manifest.files) {
    const text = await get(e.url);
    if (text == null) {
      console.error(`gone: ${e.url}`);
      continue;
    }
    mkdirSync(dirname(cachePath(e.repo, e.file)), { recursive: true });
    writeFileSync(cachePath(e.repo, e.file), text);
    if (sha(text) !== e.sha256) changed += 1;
    for (const pf of PROJECT_FILES) {
      const p = cachePath(e.repo, `_project/${pf}`);
      if (existsSync(p)) continue;
      const t = await get(raw(e.repo, pf));
      if (t != null) {
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, t);
      }
    }
  }
  console.log(`fetched ${manifest.files.length} files into .corpus-cache/ (${changed} changed upstream since the manifest)`);
}

export function measure(manifest, { csv } = {}) {
  const rows = [];
  const totals = { files: 0, rules: 0, checks: 0, partial: 0, manual: 0, byType: {} };
  const perRepoRoot = new Map();
  for (const e of manifest.files) {
    const p = cachePath(e.repo, e.file);
    if (!existsSync(p)) continue;
    // give the extractor the repo's package.json etc., as it would have in a real checkout
    let root = perRepoRoot.get(e.repo);
    if (!root) {
      root = mkdtempSync(join(tmpdir(), 'rulecop-corpus-'));
      for (const pf of PROJECT_FILES) {
        const src = cachePath(e.repo, `_project/${pf}`);
        if (existsSync(src)) writeFileSync(join(root, pf), readFileSync(src));
      }
      perRepoRoot.set(e.repo, root);
    }
    const { rules } = extractRules([{ name: e.file, text: readFileSync(p, 'utf8') }], root);
    totals.files += 1;
    for (const r of rules) {
      // a merged/deduped rule can carry several sources; count each rule text once
      totals.rules += 1;
      if (r.check) {
        totals.checks += 1;
        if (r.not_checked) totals.partial += 1;
        const key = r.check.type + (r.check.level === 'warn' ? ' (warn)' : '');
        totals.byType[key] = (totals.byType[key] || 0) + 1;
      } else totals.manual += 1;
      rows.push([e.repo, r.source, r.check ? r.check.type : 'manual', r.check ? r.check.pattern || [].concat(r.check.builtin || []).join(' ') || (r.check.paths || []).join(' ') || '' : r.manual, r.rule]);
    }
  }
  for (const root of perRepoRoot.values()) rmSync(root, { recursive: true, force: true });
  if (csv) {
    const q = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
    writeFileSync(csv, ['repo,source,type,detail,rule', ...rows.map((r) => r.map(q).join(','))].join('\n') + '\n');
  }
  totals.coverage = totals.rules ? totals.checks / totals.rules : 0;
  return totals;
}

// Does a generated rule do what the label says a correct check must do?
function satisfies(rule, expect) {
  if (!rule.check || rule.check.type !== expect.type) return false;
  let c;
  try {
    c = normalizeConfig({ rules: [{ id: 'x', check: rule.check }] }).rules[0].check;
  } catch {
    return false;
  }
  const t = (re, str) => {
    re.lastIndex = 0;
    return re.test(str);
  };
  switch (expect.type) {
    case 'forbid_command':
    case 'require_command':
    case 'forbid_pattern':
      if (expect.file && !(matchesAny(expect.file, c.paths) && !(c.exclude && c.exclude.length && matchesAny(expect.file, c.exclude)))) return false;
      if (expect.type === 'forbid_command') return expect.match.every((m) => commandMatches(c, m)) && expect.nomatch.every((m) => !commandMatches(c, m));
      return expect.match.every((m) => t(c.regex, m)) && expect.nomatch.every((m) => !t(c.regex, m));
    case 'protect_path':
      return expect.match.every((m) => matchesAny(m, c.paths)) && expect.nomatch.every((m) => !matchesAny(m, c.paths));
    case 'require_companion':
      return expect.when.every((m) => matchesAny(m, c.when)) && expect.with.every((m) => matchesAny(m, c.with));
    case 'max_file_lines':
      return c.max === expect.max;
    case 'commit_message': {
      const ok = (m) => {
        const text = c.scope === 'subject' ? m.split('\n')[0] : m;
        if (c.forbid && t(c.forbid, text)) return false;
        if (c.require && !t(c.require, text)) return false;
        return true;
      };
      return expect.ok.every(ok) && expect.bad.every((m) => !ok(m));
    }
    default:
      return false;
  }
}

export function evaluateSample(evalDoc, extract = extractRules) {
  const cacheRules = new Map();
  const out = { items: 0, notRule: 0, judgement: 0, checkable: 0, correct: 0, produced: 0, wrongOnRule: 0, wrongOnNonRule: 0, judged: 0, missing: 0, details: [] };
  for (const it of evalDoc.items) {
    const p = cachePath(it.repo, it.file);
    if (!existsSync(p)) {
      out.missing += 1;
      continue;
    }
    const key = `${it.repo}/${it.file}`;
    if (!cacheRules.has(key)) {
      const root = mkdtempSync(join(tmpdir(), 'rulecop-eval-'));
      for (const pf of PROJECT_FILES) {
        const src = cachePath(it.repo, `_project/${pf}`);
        if (existsSync(src)) writeFileSync(join(root, pf), readFileSync(src));
      }
      cacheRules.set(key, extract([{ name: it.file, text: readFileSync(p, 'utf8') }], root).rules);
      rmSync(root, { recursive: true, force: true });
    }
    const src = `${it.file}:${it.line}`;
    const rules = cacheRules.get(key).filter((r) => r.source.split(/,\s*/).includes(src));
    const checks = rules.filter((r) => r.check && r.check.type !== 'judge');
    const judged = rules.some((r) => r.check && r.check.type === 'judge');
    out.items += 1;
    if (it.label === 'not_rule') out.notRule += 1;
    else if (it.label === 'judgement') out.judgement += 1;
    else out.checkable += 1;
    if (judged && it.label !== 'not_rule') out.judged += 1;
    if (!checks.length) {
      out.details.push([it.label, 'none', it.excerpt]);
      continue;
    }
    out.produced += 1;
    const ok = it.label === 'checkable' && checks.some((r) => satisfies(r, it.expect));
    if (ok) out.correct += 1;
    else if (it.label === 'not_rule') out.wrongOnNonRule += 1;
    else out.wrongOnRule += 1;
    out.details.push([it.label, ok ? 'correct' : 'wrong', it.excerpt, checks.map((r) => `${r.check.type}: ${(r.check.pattern || [].concat(r.check.builtin || []).join(' ') || (r.check.paths || r.check.when || []).join(' ')).slice(0, 70)}`).join(' | ')]);
  }
  const rules = out.checkable + out.judgement;
  out.coverage = rules ? out.correct / rules : 0;
  out.checkableRecall = out.checkable ? out.correct / out.checkable : 0;
  out.precision = out.produced ? out.correct / out.produced : 0;
  return out;
}

// What would `init --llm` do with each labelled line? Sends every labelled line's text (not just the
// ones heuristics left manual), so it measures the LLM alone. Needs a real backend to mean anything.
export async function evaluateLlm(evalDoc, { backend, env = process.env } = {}) {
  const items = evalDoc.items.filter((it) => existsSync(cachePath(it.repo, it.file)));
  const texts = items.map((it) => {
    const all = extractRules([{ name: it.file, text: readFileSync(cachePath(it.repo, it.file), 'utf8') }], tmpdir()).rules;
    const r = all.find((x) => x.source.split(/,\s*/).includes(`${it.file}:${it.line}`));
    return { rule: r ? r.rule : it.excerpt };
  });
  const validate = (check) => normalizeConfig({ rules: [{ id: 'x', check }] });
  const props = await proposeChecks(texts, { backend, env, validate });
  const out = { checkable: 0, judgement: 0, notRule: 0, correct: 0, wrongCheck: 0, judgedReal: 0, judgedNonRule: 0, checksOnNonRule: 0 };
  items.forEach((it, i) => {
    const p = props.get(i);
    if (it.label === 'not_rule') out.notRule += 1;
    else if (it.label === 'judgement') out.judgement += 1;
    else out.checkable += 1;
    if (!p) return;
    if (p.kind === 'check') {
      if (it.label === 'checkable' && satisfies({ check: p.check }, it.expect)) out.correct += 1;
      else if (it.label === 'not_rule') out.checksOnNonRule += 1;
      else out.wrongCheck += 1;
    } else if (p.kind === 'judge') {
      if (it.label === 'not_rule') out.judgedNonRule += 1;
      else out.judgedReal += 1;
    }
  });
  return out;
}

async function build(listFile) {
  const files = [];
  for (const line of readFileSync(listFile, 'utf8').split('\n')) {
    const [repo, file] = line.trim().split(/\s+/);
    if (!repo || !file) continue;
    const url = raw(repo, file);
    const text = await get(url);
    if (text == null) continue;
    files.push({ repo, file, url, sha256: sha(text), lines: text.split('\n').length });
  }
  const manifest = { fetched: new Date().toISOString().slice(0, 10), note: 'Public agent instruction files; content is not redistributed here.', files };
  mkdirSync(dirname(MANIFEST), { recursive: true });
  writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2) + '\n');
  console.log(`wrote ${files.length} entries to corpus/manifest.json`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [cmd, arg, val] = process.argv.slice(2);
  if (cmd === 'build') await build(arg);
  else {
    const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
    if (cmd === 'fetch') await fetchAll(manifest);
    else if (cmd === 'eval') {
      const file = process.argv.includes('--holdout') ? 'holdout.json' : process.argv.includes('--test') ? 'test.json' : 'eval.json';
      const r = evaluateSample(JSON.parse(readFileSync(join(ROOT, 'corpus', file), 'utf8')));
      console.log(`corpus/${file}`);
      if (process.argv.includes('--details')) for (const d of r.details) if (d[1] !== 'none' || d[0] === 'checkable') console.log(d.join('  ||  '));
      console.log(`sample: ${r.items} lines (${r.notRule} not rules, ${r.judgement} judgement, ${r.checkable} checkable)${r.missing ? `, ${r.missing} missing` : ''}`);
      console.log(`correct checks: ${r.correct}  -> coverage of real rules ${(r.coverage * 100).toFixed(1)}% (${r.correct}/${r.checkable + r.judgement}), of checkable rules ${(r.checkableRecall * 100).toFixed(1)}% (${r.correct}/${r.checkable})`);
      console.log(`lines given a check: ${r.produced}  -> precision ${(r.precision * 100).toFixed(1)}% (wrong: ${r.wrongOnRule} on real rules, ${r.wrongOnNonRule} on non-rules)`);
    } else if (cmd === 'eval-llm') {
      const file = process.argv.includes('--holdout') ? 'holdout.json' : process.argv.includes('--test') ? 'test.json' : 'eval.json';
      const backend = pickBackend(process.env.RULECOP_LLM_BACKEND || 'auto');
      console.error(`sending the labelled lines in corpus/${file} to ${describeBackend(backend)}`);
      const r = await evaluateLlm(JSON.parse(readFileSync(join(ROOT, 'corpus', file), 'utf8')), { backend });
      const real = r.checkable + r.judgement;
      console.log(`corpus/${file}: ${real} real rules (${r.checkable} checkable, ${r.judgement} judgement), ${r.notRule} not rules`);
      console.log(`correct mechanical checks: ${r.correct}/${r.checkable}; wrong checks: ${r.wrongCheck} on real rules, ${r.checksOnNonRule} on non-rules`);
      console.log(`sent to judge: ${r.judgedReal}/${real} real rules (+${r.judgedNonRule} non-rules); judge accuracy needs sessions and isn't scored here`);
      console.log(`covered by a correct check or a judge rule: ${(((r.correct + r.judgedReal) / real) * 100).toFixed(1)}% (${r.correct + r.judgedReal}/${real})`);
    } else if (cmd === 'measure') {
      const t = measure(manifest, { csv: arg === '--csv' ? val : null });
      console.log(`files: ${t.files}  rules: ${t.rules}  checks: ${t.checks} (${t.partial} partial)  manual: ${t.manual}  coverage: ${(t.coverage * 100).toFixed(1)}%`);
      for (const [k, v] of Object.entries(t.byType).sort((a, b) => b[1] - a[1])) console.log(`  ${k.padEnd(24)} ${v}`);
    } else {
      console.error('usage: node scripts/corpus.js fetch | measure [--csv out.csv] | eval [--details] | build <list>');
      process.exit(2);
    }
  }
}
