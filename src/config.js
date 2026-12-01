import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';

export const CONFIG_NAME = '.rulecop.yml';
export const CHECK_TYPES = ['forbid_pattern', 'require_pattern', 'forbid_command', 'require_command', 'protect_path'];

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
    const rule = { id, text: r.rule ? String(r.rule) : id, source: r.source ? String(r.source) : null };
    if (r.manual !== undefined && r.manual !== null && r.manual !== false) {
      out.push({ ...rule, manual: String(r.manual === true ? 'marked manual' : r.manual) });
      return;
    }
    const c = r.check;
    if (!c || typeof c !== 'object') throw new ConfigError(`${where}: needs either "check:" or "manual:"`);
    if (!CHECK_TYPES.includes(c.type)) {
      throw new ConfigError(`${where}: check.type must be one of ${CHECK_TYPES.join(', ')} (got ${JSON.stringify(c.type)})`);
    }
    const check = { type: c.type };
    if (c.type === 'protect_path') {
      check.paths = asList(c.paths);
      if (!check.paths.length) throw new ConfigError(`${where}: protect_path needs "paths"`);
    } else {
      if (!c.pattern) throw new ConfigError(`${where}: ${c.type} needs "pattern"`);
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
