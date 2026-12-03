import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { BUILTINS, BUILTIN_NAMES } from './bans.js';

export const CONFIG_NAME = '.rulecop.yml';
export const CHECK_TYPES = [
  'forbid_pattern',
  'require_pattern',
  'forbid_command',
  'require_command',
  'protect_path',
  'require_companion',
  'max_file_lines',
  'commit_message',
  'judge',
];

export class ConfigError extends Error {}

function compile(pattern, flags, where) {
  try {
    return new RegExp(pattern, flags || '');
  } catch (err) {
    throw new ConfigError(`${where}: bad regex ${JSON.stringify(pattern)}: ${err.message}`);
  }
}

function asList(v) {
  if (v == null) return [];
  return Array.isArray(v) ? v.map(String) : [String(v)];
}

/** Validate a parsed config object and compile its regexes. */
export function normalizeConfig(raw, file = CONFIG_NAME) {
  if (!raw || typeof raw !== 'object') throw new ConfigError(`${file} is empty or not a mapping`);
  const rules = Array.isArray(raw.rules) ? raw.rules : [];
  const ids = new Set();
  const out = [];
  rules.forEach((r, i) => {
    const where = `${file} rules[${i}]${r && r.id ? ` (${r.id})` : ''}`;
    if (!r || typeof r !== 'object') throw new ConfigError(`${where}: must be a mapping`);
    const id = String(r.id || `rule-${i + 1}`);
    if (ids.has(id)) throw new ConfigError(`${where}: duplicate id "${id}"`);
    ids.add(id);
    const rule = { id, text: r.rule ? String(r.rule) : id, source: r.source ? String(r.source) : null, proposedBy: r.proposed_by ? String(r.proposed_by) : null };
    // only rules a person has confirmed (`rulecop confirm`, or by hand) are enforced by the hooks
    if (r.confirmed !== undefined && typeof r.confirmed !== 'boolean') throw new ConfigError(`${where}: confirmed must be true or false`);
    rule.confirmed = r.confirmed === true;
    // parts of the rule its check doesn't cover (written by init); `check` reports PARTIAL instead of PASS
    rule.notChecked = r.not_checked !== undefined && r.not_checked !== null && r.not_checked !== false && String(r.not_checked).trim() ? String(r.not_checked).trim() : null;
    if (r.manual !== undefined && r.manual !== null && r.manual !== false) {
      out.push({ ...rule, manual: String(r.manual === true ? 'marked manual' : r.manual) });
      return;
    }
    const c = r.check;
    if (!c || typeof c !== 'object') throw new ConfigError(`${where}: needs either "check:" or "manual:"`);
    if (!CHECK_TYPES.includes(c.type)) {
      throw new ConfigError(`${where}: check.type must be one of ${CHECK_TYPES.join(', ')} (got ${JSON.stringify(c.type)})`);
    }
    const check = { type: c.type, level: c.level === 'warn' ? 'warn' : 'error' };
    if (c.level && !['warn', 'error'].includes(c.level)) throw new ConfigError(`${where}: level must be warn or error`);
    if (c.type === 'protect_path') {
      check.paths = asList(c.paths);
      if (!check.paths.length) throw new ConfigError(`${where}: protect_path needs "paths"`);
      check.onlyNewFiles = c.only_new_files === true;
    } else if (c.type === 'require_companion') {
      check.when = asList(c.when);
      check.whenExclude = asList(c.when_exclude);
      check.with = asList(c.with);
      if (!check.when.length || !check.with.length) throw new ConfigError(`${where}: require_companion needs "when" and "with"`);
    } else if (c.type === 'max_file_lines') {
      check.max = Number(c.max);
      if (!Number.isInteger(check.max) || check.max < 1) throw new ConfigError(`${where}: max_file_lines needs a positive whole "max"`);
      check.paths = asList(c.paths);
      if (!check.paths.length) check.paths = ['**'];
      check.exclude = asList(c.exclude);
    } else if (c.type === 'commit_message') {
      if (!c.forbid && !c.require) throw new ConfigError(`${where}: commit_message needs "forbid" or "require"`);
      check.scope = c.scope === 'subject' ? 'subject' : 'message';
      check.flags = c.flags ? String(c.flags) : '';
      if (c.forbid) check.forbid = compile(String(c.forbid), check.flags, where);
      if (c.require) check.require = compile(String(c.require), check.flags, where);
      check.pattern = String(c.forbid || c.require);
    } else if (c.type === 'judge') {
      check.question = c.question ? String(c.question) : rule.text;
    } else if (c.type === 'forbid_command' && c.builtin !== undefined) {
      // built-in bans read the command's arguments instead of matching its text (src/bans.js)
      const names = asList(c.builtin);
      const bad = names.find((n) => !BUILTINS[n]);
      if (!names.length || bad !== undefined) throw new ConfigError(`${where}: builtin must be one or more of ${BUILTIN_NAMES.join(', ')}${bad !== undefined ? ` (got ${JSON.stringify(bad)})` : ''}`);
      const outside = asList(c.outside).map((d) => d.replace(/^\.\//, '').replace(/\/?$/, '/'));
      if (outside.length && !names.includes('rm-rf')) throw new ConfigError(`${where}: "outside" only applies to builtin rm-rf`);
      check.bans = names.map((name) => ({ name, outside: name === 'rm-rf' ? outside : [] }));
      check.builtin = names;
      if (c.pattern) {
        check.pattern = String(c.pattern);
        check.flags = c.flags ? String(c.flags) : '';
        check.regex = compile(check.pattern, check.flags, where);
      }
    } else {
      if (!c.pattern) throw new ConfigError(`${where}: ${c.type} needs "pattern"${c.type === 'forbid_command' ? ' or "builtin"' : ''}`);
      check.pattern = String(c.pattern);
      check.flags = c.flags ? String(c.flags) : '';
      check.regex = compile(check.pattern, check.flags, where);
    }
    if (c.type === 'forbid_pattern' || c.type === 'require_pattern') {
      check.paths = asList(c.paths);
      if (!check.paths.length) check.paths = ['**'];
      check.exclude = asList(c.exclude);
    }
    if (c.type === 'require_pattern') check.onlyNewFiles = c.only_new_files === true;
    if (c.type === 'require_command') {
      check.mustSucceed = c.must_succeed === true;
      check.label = c.label ? String(c.label) : check.pattern;
      check.whenChanged = asList(c.when_changed);
      check.beforeFirstEdit = c.before_first_edit === true;
    }
    out.push({ ...rule, check });
  });
  return { version: raw.version || 1, rules: out };
}

export function configPath(root) {
  return join(root, CONFIG_NAME);
}

export function loadConfig(root) {
  const p = configPath(root);
  if (!existsSync(p)) return null;
  let raw;
  try {
    raw = YAML.parse(readFileSync(p, 'utf8'));
  } catch (err) {
    throw new ConfigError(`${CONFIG_NAME}: ${err.message}`);
  }
  return normalizeConfig(raw, CONFIG_NAME);
}
