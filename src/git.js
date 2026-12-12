import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync, realpathSync } from 'node:fs';
import { join, resolve, dirname, basename } from 'node:path';

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** A git failure the user can act on; printed without a stack trace. */
export class GitError extends Error {}

const MAX_BUFFER = 64 * 1024 * 1024;

function git(cwd, args, { allowFail = false } = {}) {
  try {
    return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: MAX_BUFFER,
    });
  } catch (err) {
    if (err && err.code === 'ENOBUFS') {
      throw new GitError(`git ${args[0]} printed more than ${MAX_BUFFER / 1024 / 1024} MB; the change is too big for rulecop to read in one go. Check a smaller range (--last-commit, --base) or commit generated files separately.`);
    }
    if (allowFail) return null;
    const msg = (err.stderr || err.message || '').toString().trim();
    throw new GitError(`git ${args.join(' ')} failed: ${msg}`);
  }
}

/**
 * A path as git prints it in diff headers. Names with a space get a trailing TAB on the ---/+++
 * lines; names with a tab, newline, quote, backslash or control character are C-quoted:
 * "a/my\tfile" (https://git-scm.com/docs/git-config#Documentation/git-config.txt-corequotePath).
 */
export function unquoteGitPath(raw) {
  let s = String(raw).replace(/\t$/, '').replace(/\r$/, '');
  if (!(s.length >= 2 && s.startsWith('"') && s.endsWith('"'))) return s;
  s = s.slice(1, -1);
  const bytes = [];
  const esc = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c !== '\\') {
      bytes.push(...Buffer.from(c, 'utf8'));
      continue;
    }
    const n = s[i + 1];
    if (/[0-7]/.test(n || '') && /^[0-7]{3}/.test(s.slice(i + 1, i + 4))) {
      bytes.push(parseInt(s.slice(i + 1, i + 4), 8));
      i += 3;
    } else if (n in esc) {
      bytes.push(esc[n]);
      i += 1;
    } else {
      bytes.push(92);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

const QUOTED = String.raw`"(?:[^"\\]|\\.)*"`;
// quoted names first, then "a/<name> b/<name>" (for an unquoted name with spaces, the last " b/" splits it)
const DIFF_GIT = [
  new RegExp(String.raw`^diff --git (${QUOTED}) (${QUOTED})$`),
  new RegExp(String.raw`^diff --git (${QUOTED}) (b/.*)$`),
  new RegExp(String.raw`^diff --git (a/.*) (${QUOTED})$`),
  /^diff --git (a\/.*) (b\/.*)$/,
];

function stripPrefix(p, prefix) {
  return p.startsWith(prefix) ? p.slice(prefix.length) : p;
}

export function repoRoot(cwd) {
  const out = git(cwd, ['rev-parse', '--show-toplevel'], { allowFail: true });
  return out ? out.trim() : null;
}

function hasCommit(cwd, ref) {
  return git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFail: true }) !== null;
}

/**
 * Parse `git diff --unified=0` output into files with added lines.
 * Returns [{ path, status: 'added'|'modified'|'deleted'|'renamed', added: [{ line, text }] }]
 */
export function parseUnifiedDiff(text) {
  const files = [];
  let cur = null;
  let newLine = 0;
  for (const raw of text.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      cur = { path: null, oldPath: null, status: 'modified', added: [], binary: false };
      files.push(cur);
      const m = DIFF_GIT.map((re) => raw.match(re)).find(Boolean);
      if (m) {
        cur.oldPath = stripPrefix(unquoteGitPath(m[1]), 'a/');
        cur.path = stripPrefix(unquoteGitPath(m[2]), 'b/');
      }
      continue;
    }
    if (!cur) continue;
    if (raw.startsWith('new file mode')) cur.status = 'added';
    else if (raw.startsWith('deleted file mode')) cur.status = 'deleted';
    else if (raw.startsWith('rename to ')) {
      cur.path = unquoteGitPath(raw.slice('rename to '.length));
      cur.status = 'renamed';
    } else if (raw.startsWith('rename from ')) cur.oldPath = unquoteGitPath(raw.slice('rename from '.length));
    else if (raw.startsWith('Binary files')) cur.binary = true;
    else if (raw.startsWith('+++ ')) {
      const p = unquoteGitPath(raw.slice(4));
      if (p !== '/dev/null') cur.path = stripPrefix(p, 'b/');
    } else if (raw.startsWith('--- ')) {
      const p = unquoteGitPath(raw.slice(4));
      if (p !== '/dev/null') cur.oldPath = stripPrefix(p, 'a/');
    } else if (raw.startsWith('@@')) {
      const m = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      newLine = m ? Number(m[1]) : 0;
    } else if (raw.startsWith('+')) {
      cur.added.push({ line: newLine, text: raw.slice(1) });
      newLine += 1;
    } else if (raw.startsWith(' ')) {
      newLine += 1;
    }
  }
  for (const f of files) {
    if (f.status === 'deleted') f.path = f.oldPath;
  }
  return files.filter((f) => f.path);
}

function untrackedFiles(root) {
  const out = git(root, ['ls-files', '--others', '--exclude-standard', '-z'], { allowFail: true }) || '';
  const files = [];
  // an untracked node_modules (repo without a .gitignore) is never the agent's work
  for (const p of out.split('\0').filter((x) => x && !/(^|\/)node_modules\//.test(x))) {
    let content = '';
    try {
      content = readFileSync(join(root, p), 'utf8');
    } catch {
      continue;
    }
    if (content.includes('\0')) {
      files.push({ path: p, status: 'added', added: [], binary: true });
      continue;
    }
    const lines = content.split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    files.push({
      path: p,
      status: 'added',
      added: lines.map((text, i) => ({ line: i + 1, text })),
      binary: false,
    });
  }
  return files;
}

/**
 * Collect changes for a mode:
 *   'working'      staged + unstaged changes vs HEAD, plus untracked files (default)
 *   'last-commit'  HEAD~1..HEAD
 *   { base: ref }  merge-base(ref, HEAD) .. working tree, plus untracked files
 */
export function collectDiff(root, mode = 'working') {
  const args = ['diff', '--no-color', '--no-ext-diff', '--unified=0', '-M'];
  let label;
  let baseRef = null;
  let includeUntracked = true;
  if (mode === 'last-commit') {
    if (!hasCommit(root, 'HEAD')) throw new Error('no commits yet, so there is no last commit to check');
    const parent = hasCommit(root, 'HEAD~1') ? 'HEAD~1' : EMPTY_TREE;
    args.push(parent, 'HEAD');
    baseRef = parent === EMPTY_TREE ? null : parent;
    label = 'last commit (HEAD~1..HEAD)';
    includeUntracked = false;
  } else if (mode && typeof mode === 'object' && mode.base) {
    if (!hasCommit(root, mode.base)) throw new Error(`unknown git ref: ${mode.base}`);
    const mb = (git(root, ['merge-base', mode.base, 'HEAD'], { allowFail: true }) || '').trim();
    args.push(mb || mode.base);
    baseRef = mb || mode.base;
    label = `changes since ${mode.base}`;
  } else {
    baseRef = hasCommit(root, 'HEAD') ? 'HEAD' : null;
    args.push(baseRef || EMPTY_TREE);
    label = 'working tree vs HEAD';
  }
  const files = parseUnifiedDiff(git(root, args));
  if (includeUntracked) {
    const seen = new Set(files.map((f) => f.path));
    for (const f of untrackedFiles(root)) if (!seen.has(f.path)) files.push(f);
  }
  // commit messages in the range (for commit_message checks); the working tree has none of its own
  let commits = [];
  if (mode === 'last-commit') commits = commitMessages(root, `${baseRef || ''}${baseRef ? '..' : ''}HEAD`, baseRef ? null : 1);
  else if (mode && typeof mode === 'object' && mode.base && baseRef) commits = commitMessages(root, `${baseRef}..HEAD`);
  return { label, files, baseRef, commits, mode: typeof mode === 'object' ? 'base' : mode };
}

function commitMessages(root, range, max = null) {
  const args = ['log', '--format=%H%x00%P%x00%B%x1e', range];
  if (max) args.splice(1, 0, `-${max}`);
  const out = git(root, args, { allowFail: true }) || '';
  return out
    .split('\x1e')
    .map((c) => c.replace(/^\n/, ''))
    .filter((c) => c.includes('\0'))
    .map((c) => {
      const [sha, parents, message] = c.split('\0');
      return { sha: sha.slice(0, 7), parents: parents.trim() ? parents.trim().split(/\s+/).length : 0, message: message.trim() };
    });
}

/** File content at a ref, or null. */
export function readBaseFile(root, ref, relPath) {
  if (!ref) return null;
  return git(root, ['show', `${ref}:${relPath}`], { allowFail: true });
}

export function readWorkingFile(root, relPath) {
  const p = join(root, relPath);
  if (!existsSync(p)) return null;
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

// The real path of p, following symlinks; for a file that doesn't exist yet, its nearest existing folder's.
export function realPath(p) {
  const tail = [];
  let cur = resolve(p);
  for (let i = 0; i < 4096; i++) {
    try {
      return join(realpathSync.native(cur), ...tail.reverse());
    } catch {
      const up = dirname(cur);
      if (up === cur) return resolve(p);
      tail.push(basename(cur));
      cur = up;
    }
  }
  return resolve(p);
}

/** The commit HEAD's history had at a time (ISO timestamp), or null. */
export function commitBefore(root, ts) {
  if (!ts || !hasCommit(root, 'HEAD')) return null;
  const out = git(root, ['rev-list', '-1', `--before=${ts}`, 'HEAD'], { allowFail: true });
  return out && out.trim() ? out.trim() : null;
}

/**
 * The folder git runs this repo's hooks from, and the top of its work tree, as absolute paths:
 * { top, hooks }, or null (not a repo, git missing or older than 2.31). `--git-path hooks` reads
 * the configured core.hooksPath (else <git dir>/hooks, shared by worktrees). Config passed in the
 * environment (GIT_CONFIG_*) is left out, so this is the repo's own setting. repoArgs: git's own
 * options that point it at another repo or work tree (`-C dir`, `--git-dir=x`, `--work-tree=y`),
 * read from `cwd` as git reads them. core.fsmonitor is switched off, so looking can't run a program.
 */
export function gitHooksFolder(cwd, repoArgs = [], timeout = 5000) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^GIT_CONFIG/.test(k)) delete env[k];
  try {
    const out = execFileSync('git', ['-c', 'core.fsmonitor=false', ...repoArgs, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-path', 'hooks'], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout,
    });
    const [top, hooks] = out.split(/\r?\n/);
    return top && hooks ? { top, hooks } : null;
  } catch {
    return null;
  }
}

/** Most git lookups for other repos (`git -C <dir>`) one check makes; past it they count as unknown. */
export const MAX_HOOKS_LOOKUPS = 8;
/**
 * gitHooksFolder for the repo a git command points at (`git -C src`, `--work-tree=.`), cached by
 * folder and options. At most MAX_HOOKS_LOOKUPS distinct lookups, all of them together within
 * `budgetMs`, so a command with many `git -C` can't hold the hook up; past either, null (unknown).
 * `until` (a Date.now() time): no lookup runs past it either, so a hanging one can't take a caller
 * with its own time limit past that limit.
 */
export function hooksFolderLookup({ max = MAX_HOOKS_LOOKUPS, budgetMs = 5000, until = Infinity } = {}) {
  const memo = new Map();
  let used = 0;
  let spent = 0;
  return (cwd, repoArgs = []) => {
    const key = JSON.stringify([cwd, repoArgs]);
    if (memo.has(key)) return memo.get(key);
    let out = null;
    const left = Math.min(budgetMs - spent, until - Date.now());
    if (used < max && left > 0) {
      used += 1;
      const t0 = Date.now();
      out = gitHooksFolder(cwd, repoArgs, Math.max(1, left));
      spent += Date.now() - t0;
    }
    memo.set(key, out);
    return out;
  };
}
