// Small glob matcher. Node 18 has no built-in one (path.matchesGlob arrived in 22).
// Supports **, *, ?, {a,b} and bracket expressions ([abc], [!a-z], [[:alpha:]]). Paths are matched
// with forward slashes.

// POSIX character classes in a bracket expression, as JS class contents (the C locale's members;
// https://pubs.opengroup.org/onlinepubs/9799919799/basedefs/V1_chap07.html#tag_07_03_01).
const CLASSES = {
  alpha: 'A-Za-z',
  digit: '0-9',
  alnum: 'A-Za-z0-9',
  upper: 'A-Z',
  lower: 'a-z',
  xdigit: '0-9A-Fa-f',
  space: ' \\t\\n\\r\\f\\v',
  blank: ' \\t',
  punct: '!-\\/:-@\\[-`{-~',
  print: ' -~',
  graph: '!-~',
  cntrl: '\\x00-\\x1f\\x7f',
  word: 'A-Za-z0-9_',
};
const classChar = (c) => c.replace(/[\\\]\[^-]/g, '\\$&');

/**
 * The bracket expression that starts at s[i] ("["), read as the shell and fnmatch read it
 * (https://pubs.opengroup.org/onlinepubs/9799919799/utilities/V3_chap02.html#tag_19_14_01): a leading
 * ! or ^ negates it, a ] right after [ or [! is a member, and [:name:], [=c=] and [.c.] are single
 * members (so `[[:punct:]]` is one class, not `[[:punct:]` and a literal `]`). Returns
 * { negated, body, end } where body is the JS class contents and end the index of the closing ],
 * or null when there is no closing ] (the [ is then a literal character). `unknown` is set when it
 * holds a class or collating name this reader doesn't know; the caller decides what that means.
 * caretNegates: false reads a leading ^ as a plain member, as dash 0.5 does (only ! negates there;
 * bash, zsh and fnmatch also negate with ^).
 */
export function bracketExpr(s, i, { caretNegates = true } = {}) {
  let j = i + 1;
  let negated = false;
  if (s[j] === '!' || (caretNegates && s[j] === '^')) {
    negated = true;
    j += 1;
  }
  let body = '';
  let unknown = false;
  let first = true;
  while (j < s.length) {
    const c = s[j];
    if (c === ']' && !first) return { negated, body, end: j, unknown };
    first = false;
    if (c === '[' && (s[j + 1] === ':' || s[j + 1] === '=' || s[j + 1] === '.')) {
      const kind = s[j + 1];
      const close = s.indexOf(kind + ']', j + 2);
      if (close !== -1) {
        const name = s.slice(j + 2, close);
        if (kind === ':') {
          if (Object.hasOwn(CLASSES, name)) body += CLASSES[name];
          else unknown = true;
        } else if ([...name].length === 1) body += classChar(name);
        else unknown = true;
        j = close + 2;
        continue;
      }
    }
    if (c === '\\' && j + 1 < s.length) {
      body += classChar(s[j + 1]);
      j += 2;
      continue;
    }
    // a range a-z keeps its -; any other character is literal
    body += c === '-' && body && s[j + 1] !== ']' ? '-' : classChar(c);
    j += 1;
  }
  return null;
}

const cache = new Map();

export function globToRegExp(glob, { nocase = false } = {}) {
  const key = nocase ? `i:${glob}` : glob;
  if (cache.has(key)) return cache.get(key);
  let re = '';
  let i = 0;
  let braceDepth = 0;
  while (i < glob.length) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        // "**/" matches zero or more directories; "**" at the end matches anything
        if (glob[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
        } else {
          re += '.*';
          i += 2;
        }
      } else {
        re += '[^/]*';
        i += 1;
      }
    } else if (c === '?') {
      re += '[^/]';
      i += 1;
    } else if (c === '{') {
      braceDepth += 1;
      re += '(?:';
      i += 1;
    } else if (c === '}' && braceDepth > 0) {
      braceDepth -= 1;
      re += ')';
      i += 1;
    } else if (c === ',' && braceDepth > 0) {
      re += '|';
      i += 1;
    } else if (c === '[') {
      const b = bracketExpr(glob, i);
      if (!b) {
        re += '\\[';
        i += 1;
      } else {
        // never matches "/"; a class it doesn't know matches any one character (a protected path
        // is matched by more, not fewer)
        re += b.unknown ? '[^/]' : b.negated ? `[^/${b.body}]` : `(?!/)[${b.body}]`;
        i = b.end + 1;
      }
    } else {
      re += c.replace(/[.+^$()|\\]/g, '\\$&');
      i += 1;
    }
  }
  const out = new RegExp(`^${re}$`, nocase ? 'i' : '');
  cache.set(key, out);
  return out;
}

export function normalizePath(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '');
}

export function matchesAny(path, globs, { nocase = false } = {}) {
  if (!globs || globs.length === 0) return true;
  const p = normalizePath(path);
  return globs.some((g) => globToRegExp(normalizePath(g), { nocase }).test(p));
}
