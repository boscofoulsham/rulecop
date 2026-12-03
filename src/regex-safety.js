// Guards for regexes rulecop didn't write itself (LLM proposals) and for regexes run inside a hook,
// where a slow match would stall every tool call until the agent's hook timeout.

import vm from 'node:vm';
import { matchesAny } from './glob.js';

let ctx = null;

const cpuMs = (u) => (u.user + u.system) / 1000;

/**
 * regex.test(text) with a time limit. Returns true/false, or null if it ran out of time.
 * JavaScript can't interrupt a running regex itself; vm's timeout can (V8 checks for
 * interrupts while backtracking). Costs about half a millisecond per call.
 *
 * vm's timeout is wall-clock time, so a process that is starved of CPU (a busy machine, a
 * parallel test run, a suspended laptop) can time out on a trivial regex. A timeout only counts
 * if the process actually spent at least half the budget on the CPU; otherwise it is retried
 * with twice the budget. A genuinely slow regex burns its budget on the first attempt (or, on a
 * busy machine, over several attempts: CPU time used by all attempts together counts).
 * Without a `deadline` it gives up after 3 attempts (at most 7x `ms`); with one (a Date.now()
 * time), it keeps retrying a starved run until the deadline and never runs past it.
 */
export function timedTest(regex, text, ms = 250, { cpuUsage = process.cpuUsage, deadline, now = Date.now } = {}) {
  let budget = ms;
  let spent = 0;
  for (let attempt = 1; ; attempt++) {
    const left = deadline === undefined ? budget : Math.min(budget, deadline - now());
    if (left < 1) return null;
    const before = cpuUsage();
    const hit = runWithTimeout(regex, text, left);
    if (hit !== null) return hit;
    const used = cpuMs(cpuUsage(before));
    spent += used;
    // CPU-bound: this attempt, or all of them together, used the CPU time a slow regex would
    if (used >= left / 2 || spent >= ms) return null;
    if (deadline === undefined && attempt >= 3) return null;
    budget = Math.min(budget * 2, 8 * ms);
  }
}

let outer = null;

/**
 * fn() with a wall-clock time limit: { value } or { timedOut: true }. Like timedTest, this uses
 * vm's timeout, which stops any JavaScript running past it (functions from this module included,
 * and regex calls with their own shorter limits inside it); a blocking system call finishes first.
 */
export function runWithin(fn, ms) {
  if (!outer) outer = vm.createContext({});
  outer.fn = fn;
  try {
    return { value: vm.runInContext('fn()', outer, { timeout: Math.max(1, Math.floor(ms)) }) };
  } catch (err) {
    if (err && err.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return { timedOut: true };
    throw err;
  } finally {
    outer.fn = null;
  }
}

function runWithTimeout(regex, text, ms) {
  if (!ctx) ctx = vm.createContext({});
  ctx.re = regex;
  ctx.s = text;
  try {
    regex.lastIndex = 0;
    return vm.runInContext('re.test(s)', ctx, { timeout: ms }) === true;
  } catch (err) {
    if (err && err.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return null;
    throw err;
  } finally {
    ctx.re = null;
    ctx.s = null;
  }
}

/**
 * Static check for nested quantifiers such as (a+)+ or (\w*)*: the usual cause of catastrophic
 * backtracking. Conservative: flags a quantified group that itself contains a quantifier.
 */
export function hasNestedQuantifier(pattern) {
  const stack = [];
  let quantInside = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '\\') {
      i += 1;
      continue;
    }
    if (c === '[') {
      // skip a character class
      for (i += 1; i < pattern.length && pattern[i] !== ']'; i++) if (pattern[i] === '\\') i += 1;
      continue;
    }
    if (c === '(') {
      stack.push(quantInside);
      quantInside = false;
      continue;
    }
    if (c === ')') {
      const inner = quantInside;
      quantInside = stack.length ? stack.pop() : false;
      const next = pattern[i + 1];
      const quantified = next === '*' || next === '+' || (next === '{' && /^\{\d*,\d*\}|^\{\d+\}/.test(pattern.slice(i + 1)) && !/^\{(\d+)\}|^\{0?,?1\}/.test(pattern.slice(i + 1)));
      if (inner && quantified) return true;
      if (inner) quantInside = true;
      continue;
    }
    if (c === '*' || c === '+' || (c === '{' && /^\{\d*,\d*\}/.test(pattern.slice(i)))) quantInside = true;
  }
  return false;
}

// Text a real rule never forbids: if a pattern matches most of it, it matches (nearly) everything.
const BENIGN_COMMANDS = ['ls', 'ls -la', 'git status', 'git diff', 'cd src', 'cat README.md', 'echo hi', 'pwd', 'git log --oneline -5', 'node --version'];
const BENIGN_LINES = ['', 'x', '}', 'const a = 1;', 'return x;', 'import os', 'def f(x):', '  // ok', 'let total = 0', '</div>'];
const BENIGN_PATHS = ['README.md', 'src/index.ts', 'package.json', 'lib/a/b.py', 'docs/guide.md', 'test/a.test.js', 'Makefile', 'x/y/z.txt'];
const SLOW_PROBES = ['a'.repeat(40) + '!', ' '.repeat(40) + '!', 'aaaa aaaa aaaa aaaa aaaa aaaa aaaa aaaa aaaa !', '-'.repeat(40) + '!', '/'.repeat(40) + '!', 'x='.repeat(25) + '!'];

function regexProblem(source, flags, benign, what) {
  let re;
  try {
    re = new RegExp(source, flags || '');
  } catch (err) {
    return `bad regex: ${err.message}`;
  }
  if (hasNestedQuantifier(source)) return 'regex has nested quantifiers (like (a+)+), which can hang on some input';
  for (const probe of SLOW_PROBES) {
    if (timedTest(re, probe, 100) === null) return 'regex is too slow on some input (catastrophic backtracking)';
  }
  if (benign) {
    const hits = benign.filter((s) => timedTest(re, s, 100));
    if (hits.length >= Math.ceil(benign.length / 2)) return `regex matches almost any ${what} (e.g. ${JSON.stringify(hits[0])})`;
  }
  return null;
}

/**
 * Why a check proposed by an LLM shouldn't be used, or null if it looks sane.
 * `check` is the raw config object ({ type, pattern, paths, ... }).
 */
export function proposalProblem(check) {
  if (!check || typeof check !== 'object') return 'not an object';
  const flags = check.flags ? String(check.flags) : '';
  switch (check.type) {
    case 'forbid_command':
      return regexProblem(String(check.pattern || ''), flags, BENIGN_COMMANDS, 'command');
    case 'require_command':
      return regexProblem(String(check.pattern || ''), flags, ['', 'x'], 'command');
    case 'forbid_pattern':
      return regexProblem(String(check.pattern || ''), flags, BENIGN_LINES, 'line of code');
    case 'require_pattern':
      return regexProblem(String(check.pattern || ''), flags, ['', 'x'], 'file');
    case 'commit_message':
      if (check.forbid) return regexProblem(String(check.forbid), flags, ['fix: typo', 'Add tests', 'feat(api): add x', 'Update README.md'], 'commit message');
      if (check.require) return regexProblem(String(check.require), flags, null, 'commit message');
      return null;
    case 'protect_path': {
      const paths = [].concat(check.paths || []).map(String);
      const hits = BENIGN_PATHS.filter((p) => matchesAny(p, paths));
      if (hits.length >= Math.ceil(BENIGN_PATHS.length / 2)) return `paths ${JSON.stringify(paths)} match almost every file`;
      return null;
    }
    default:
      return null;
  }
}
