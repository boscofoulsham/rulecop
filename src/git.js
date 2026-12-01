import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

function git(cwd, args, { allowFail = false } = {}) {
  try {
    return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (err) {
    if (allowFail) return null;
    const msg = (err.stderr || err.message || '').toString().trim();
    throw new Error(`git ${args.join(' ')} failed: ${msg}`);
  }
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
      const m = raw.match(/^diff --git a\/(.*) b\/(.*)$/);
      if (m) {
        cur.oldPath = m[1];
        cur.path = m[2];
      }
      continue;
    }
    if (!cur) continue;
    if (raw.startsWith('new file mode')) cur.status = 'added';
    else if (raw.startsWith('deleted file mode')) cur.status = 'deleted';
    else if (raw.startsWith('rename to ')) {
      cur.path = raw.slice('rename to '.length);
      cur.status = 'renamed';
    } else if (raw.startsWith('rename from ')) cur.oldPath = raw.slice('rename from '.length);
    else if (raw.startsWith('Binary files')) cur.binary = true;
    else if (raw.startsWith('+++ ')) {
      const p = raw.slice(4);
      if (p !== '/dev/null') cur.path = p.replace(/^b\//, '');
    } else if (raw.startsWith('--- ')) {
      const p = raw.slice(4);
      if (p !== '/dev/null') cur.oldPath = p.replace(/^a\//, '');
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
  const args = ['log', '--format=%H%x00%B%x1e', range];
  if (max) args.splice(1, 0, `-${max}`);
  const out = git(root, args, { allowFail: true }) || '';
  return out
    .split('\x1e')
    .map((c) => c.replace(/^\n/, ''))
    .filter((c) => c.includes('\0'))
    .map((c) => {
      const [sha, message] = c.split('\0');
      return { sha: sha.slice(0, 7), message: message.trim() };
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
