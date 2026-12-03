// Small glob matcher. Node 18 has no built-in one (path.matchesGlob arrived in 22).
// Supports **, *, ?, {a,b} and [abc]. Paths are matched with forward slashes.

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
      const end = glob.indexOf(']', i);
      if (end === -1) {
        re += '\\[';
        i += 1;
      } else {
        re += glob.slice(i, end + 1);
        i = end + 1;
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
