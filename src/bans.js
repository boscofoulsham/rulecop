// Built-in command bans: force push, rm -rf, git reset --hard, skipping git hooks.
// They read the commands a command line runs (shell.js), then git's and rm's own options, so
// equivalent spellings match too: `git -C dir push -fu`, `git push origin +main`, `rm -r -f`,
// `/bin/rm -Rf`, `git commit -n`. Option syntax follows the man pages:
//   git          https://git-scm.com/docs/git (global options before the subcommand)
//   git push     https://git-scm.com/docs/git-push ("+" on a refspec forces that ref; -f/--force)
//   git commit   https://git-scm.com/docs/git-commit (-n is --no-verify)
//   git reset    https://git-scm.com/docs/git-reset
//   rm           https://www.gnu.org/software/coreutils/manual/html_node/rm-invocation.html
// git and GNU tools accept an unambiguous prefix of a long option (--no-veri, --recur), so those count.

import { posix } from 'node:path';
import { commandsIn, commandName, gitCommand } from './shell.js';
import { readdirSync } from 'node:fs';
import { bracketExpr, globToRegExp } from './glob.js';

// Most paths one rm target's globs may reach before it counts as outside (it can't tell).
const MAX_GLOB_PATHS = 10000;

export { gitCommand };

// A value that looks like an option is read as one, so `-o --force` can't hide a --force (fails closed).
const LOOKS_LIKE_OPTION = /^-{1,2}[A-Za-z][\w-]*(?:=.*)?$/;

/**
 * Split arguments into short flags, long option names and positionals.
 * shortArg: short options that take a value (the rest of the word, or the next word);
 * shortOptional: short options whose value can only be attached (-S<keyid>);
 * longArg: long options that take the next word as their value when not given with "=".
 */
export function scanArgs(args, { shortArg = '', shortOptional = '', longArg = [] } = {}) {
  const shorts = new Set();
  const longs = [];
  const positionals = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const name = a.slice(2).split('=')[0];
      longs.push(name);
      if (!a.includes('=') && longArg.includes(name) && i + 1 < args.length && !LOOKS_LIKE_OPTION.test(args[i + 1])) i += 1;
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      for (let k = 1; k < a.length; k++) {
        const ch = a[k];
        shorts.add(ch);
        if (shortOptional.includes(ch)) break;
        if (shortArg.includes(ch)) {
          if (k === a.length - 1 && i + 1 < args.length && !LOOKS_LIKE_OPTION.test(args[i + 1])) i += 1;
          break;
        }
      }
      continue;
    }
    positionals.push(a);
  }
  return { shorts, longs, positionals };
}

// --name, or a prefix of it at least `min` characters long
function hasLong(longs, name, min = name.length) {
  return longs.some((l) => l.length >= min && name.startsWith(l));
}

function forcePush(argv) {
  const g = gitCommand(argv);
  if (!g || g.sub !== 'push') return false;
  const s = scanArgs(g.args, { shortArg: 'o', longArg: ['repo', 'receive-pack', 'exec', 'push-option'] });
  // --force-with-lease and --force-if-includes are the safe forms and are allowed.
  // --mirror force-updates every remote ref ("(forced update)" in git 2.43); no other push option starts with "m"
  return s.shorts.has('f') || s.longs.includes('force') || hasLong(s.longs, 'mirror', 1) || s.positionals.some((p) => p.startsWith('+'));
}

function resetHard(argv) {
  const g = gitCommand(argv);
  if (!g || g.sub !== 'reset') return false;
  // git takes any unique prefix: no other reset option starts with "h", so `--h` is a hard reset (git 2.43)
  return hasLong(scanArgs(g.args).longs, 'hard', 1);
}

// A core.hooksPath that turns hooks off: anything but the folder git runs this repo's hooks from.
// git reads a relative core.hooksPath from the top of the work tree, not the shell's folder
// (https://git-scm.com/docs/git-config#Documentation/git-config.txt-corehooksPath, and
// https://git-scm.com/docs/githooks: hooks run from the top of the work tree). So:
// - empty, /dev/null, nul, absolute, ~, a variable, or a relative path that leads out with ..: off
//   (fails closed);
// - when the repo's hooks folder is known (ctx.hooksFolder(): `git rev-parse --git-path hooks`,
//   which reads the configured core.hooksPath, else .git/hooks), any other folder is off, even an
//   existing one in the repo (`.`, `src`, `.git`): git finds no hooks there;
// - for `git -C <dir>`, `--git-dir` or `--work-tree` (`where.repo`), the hooks folder of the repo
//   they point at, asked from git the same way (ctx.hooksFolderAt). If that can't be asked (after a
//   cd, a folder from a variable or a glob, no such repo, or past the lookup limit), off: the folder
//   can't be checked (fails closed);
// - with no repo context at all (no ctx.hooksFolder, or git can't say: not a repo, git missing),
//   only the usual hook folders (.git/hooks, .husky, .husky/_, .githooks) count as on, and only if
//   that folder exists under the repo root when the root is known.
const KNOWN_HOOK_FOLDERS = new Set(['.git/hooks', '.husky', '.husky/_', '.githooks']);
const slash = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '');
// a folder the shell would change before git sees it: a variable, $( ), ~, a glob or a {a,b} list
const UNREADABLE_DIR = /[$`~*?[{]/;
function hooksInfo(ctx, where) {
  if (!where) return ctx.hooksFolder ? { info: ctx.hooksFolder() } : { info: null };
  // no repo context (a plain check of a command): the usual names, as before
  if (!ctx.hooksFolder) return { info: null };
  if (where.moved || !ctx.hooksFolderAt || where.repo.some((w) => UNREADABLE_DIR.test(w))) return { unknown: true };
  const info = ctx.hooksFolderAt(ctx.cwd || ctx.root, where.repo);
  return info ? { info } : { unknown: true };
}
function hooksOff(value, ctx = {}, where = null) {
  const v = String(value).trim();
  if (v === '' || /^(?:\/|~|\$|`|[A-Za-z]:|nul$)/i.test(v) || v.includes('$')) return true;
  const n = posix.normalize(v.replace(/\\/g, '/')).replace(/\/+$/, '');
  if (n === '..' || n.startsWith('../')) return true;
  const { info, unknown } = hooksInfo(ctx, where);
  if (unknown) return true;
  if (info) {
    const want = slash(info.hooks);
    const got = slash(posix.join(slash(info.top), n));
    if (got === want) return false;
    if (ctx.realpath) return slash(ctx.realpath(got)) !== slash(ctx.realpath(want));
    return true;
  }
  if (!KNOWN_HOOK_FOLDERS.has(n)) return true;
  if (!where && ctx.exists && ctx.root) return !ctx.exists(posix.join(slash(ctx.root), n));
  return false;
}
const HOOKS_PATH = /^\s*core\.hookspath(?:=(.*))?$/is;
function hooksPathConfig(c, ctx, where) {
  const m = String(c).match(HOOKS_PATH);
  return m ? hooksOff(m[1] ?? '', ctx, where) : false;
}

// Environment variables that make a hook manager skip its hooks:
//   husky      HUSKY=0 (v9, https://typicode.github.io/husky/how-to.html), HUSKY_SKIP_HOOKS=1 (v4)
//   lefthook   LEFTHOOK=0 (https://lefthook.dev/usage/envs/LEFTHOOK.html)
//   pre-commit SKIP=<hook ids> (https://pre-commit.com/#temporarily-disabling-hooks)
//   git        GIT_CONFIG_PARAMETERS / GIT_CONFIG_KEY_<n> setting core.hooksPath
const HOOK_RUNNING = new Set(['commit', 'push', 'merge', 'rebase', 'am', 'cherry-pick', 'revert', 'pull', 'checkout', 'switch']);
// Results for the assignments a whole line shares (`export A=1; ...`), so a line with many of them
// and many git commands is read once, not once per command.
const sharedEnvResults = new WeakMap();
function envSkipsHooks(env, ctx, where) {
  const memo = env && env.shared ? sharedEnvResults.get(env) : null;
  const key = where ? JSON.stringify([where.moved, where.repo]) : '';
  if (memo && memo.ctx === ctx && key in memo.r) return memo.r[key];
  const vars = {};
  for (const e of env || []) {
    const i = e.indexOf('=');
    vars[e.slice(0, i).replace(/\+$/, '')] = e.slice(i + 1);
  }
  let off = false;
  if (vars.HUSKY !== undefined && /^(?:0|false)$/i.test(vars.HUSKY)) off = true;
  else if (vars.HUSKY_SKIP_HOOKS !== undefined && vars.HUSKY_SKIP_HOOKS !== '' && vars.HUSKY_SKIP_HOOKS !== '0') off = true;
  else if (vars.LEFTHOOK !== undefined && /^(?:0|false)$/i.test(vars.LEFTHOOK)) off = true;
  else if (vars.SKIP) off = true;
  else if (vars.GIT_CONFIG_PARAMETERS && /core\.hookspath/i.test(vars.GIT_CONFIG_PARAMETERS)) off = true;
  else {
    for (const [k, v] of Object.entries(vars)) {
      const n = k.match(/^GIT_CONFIG_KEY_(\d+)$/);
      if (n && /^core\.hookspath$/i.test(v) && hooksOff(vars[`GIT_CONFIG_VALUE_${n[1]}`] ?? '', ctx, where)) {
        off = true;
        break;
      }
    }
  }
  if (env && env.shared) {
    const m = memo && memo.ctx === ctx ? memo : { ctx, r: {} };
    m.r[key] = off;
    sharedEnvResults.set(env, m);
  }
  return off;
}

// Environment variables that point git at another repo or work tree, like --git-dir and
// --work-tree (https://git-scm.com/docs/git#_the_git_repository): `GIT_WORK_TREE=src git -c
// core.hooksPath=.git/hooks commit` reads the relative path from src/ (git 2.43 skips the hooks)
const REPO_ENV = /^(?:GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR)\+?=/;

function skipHooks(argv, ban, ctx = {}) {
  const g = gitCommand(argv);
  if (!g) return false;
  // after a cd, or with git -C / --git-dir / --work-tree, the repo may not be the one the hook knows.
  // GIT_DIR, GIT_WORK_TREE or GIT_COMMON_DIR set for the command (or earlier in the line) aren't
  // passed to the lookup: the folder counts as unknown, like after a cd (fails closed)
  const envMoved = !!argv.env && argv.env.some((e) => REPO_ENV.test(e));
  const where = argv.cwdMoved || envMoved || g.repo.length ? { moved: !!argv.cwdMoved || envMoved, repo: g.repo } : null;
  if (g.configs.some((c) => hooksPathConfig(c, ctx, where))) return true;
  // --config-env core.hooksPath=VAR: the path is in a variable rulecop can't read, so it fails closed
  if (g.configEnvs.some((c) => /^\s*core\.hookspath=/i.test(c))) return true;
  if (HOOK_RUNNING.has(g.sub) && envSkipsHooks(argv.env, ctx, where)) return true;
  if (g.sub === 'config') {
    // git config [--local|--global] core.hooksPath /dev/null
    const pos = scanArgs(g.args, { shortArg: 'f', longArg: ['file', 'blob', 'type', 'default', 'comment'] }).positionals;
    const k = pos.findIndex((p) => /^core\.hookspath$/i.test(p));
    if (k !== -1 && pos[k + 1] !== undefined && hooksOff(pos[k + 1], ctx, where)) return true;
  }
  const commit = g.sub === 'commit';
  const s = scanArgs(g.args, commit ? { shortArg: 'mFCct', shortOptional: 'Su', longArg: ['message', 'file', 'reuse-message', 'reedit-message', 'fixup', 'squash', 'author', 'date', 'template', 'cleanup', 'trailer', 'pathspec-from-file'] } : {});
  return hasLong(s.longs, 'no-verify', 7) || (commit && s.shorts.has('n'));
}

// Can this path component, as a glob, match `.` or `..`? Only a component that starts with a
// literal `.` can (POSIX: `*`, `?` and brackets never match a leading dot; dash and bash require
// the literal dot), so `tmp/*` and `tmp/.cache*` are fine and `.?`, `.*`, `..*`, `.[.]`,
// `.[[:punct:]]` and `.[[=.=]]` are not. Brackets are read by glob.js's bracketExpr, the same reader
// the path globs use; one with a class name it doesn't know counts as able to match `.`. Extglob
// groups (`@(..)`, `!(x)`) are treated as able to match them. A bracket that starts with `^` is read
// both ways: bash negates it, but dash 0.5 (/bin/sh on Debian and Ubuntu) reads `^` as a plain
// member, so `.[^.]` is `.x` in bash and `..` in dash; if either reading can match, it counts.
function globCanMatchDots(part) {
  if (/[@!+*?]\(/.test(part)) return true;
  if (!part.startsWith('.') || !/[*?[]/.test(part)) return false;
  return dotsMatch(part, true) || (part.includes('[^') && dotsMatch(part, false));
}
function dotsMatch(part, caretNegates) {
  let re = '';
  const rest = part.slice(1);
  for (let i = 0; i < rest.length; i++) {
    const c = rest[i];
    if (c === '*') {
      re += '.*';
      continue;
    }
    if (c === '?') {
      re += '.';
      continue;
    }
    if (c === '[') {
      const b = bracketExpr(rest, i, { caretNegates });
      if (b) {
        if (b.unknown) return true;
        re += b.negated ? `[^${b.body}]` : b.body ? `[${b.body}]` : '(?!)';
        i = b.end;
        continue;
      }
    }
    if (c === '\\' && i + 1 < rest.length) {
      i += 1;
      re += rest[i].replace(/[.+*?^${}()|[\]\\/]/g, '\\$&');
      continue;
    }
    re += c.replace(/[.+*?^${}()|[\]\\/]/g, '\\$&');
  }
  try {
    const r = new RegExp(`^(?:${re})$`, 's');
    return r.test('') || r.test('.');
  } catch {
    return true;
  }
}

// Is each rm target (as written) inside one of the folders `dirs` of the repo? Relative paths are
// read from the shell's cwd when known (else the repo root), absolute ones against the repo root;
// with ctx.realpath (the hook), the target after following symlinks has to be inside too.
// The folders, root and shell folder are worked out once per rm command, not once per target.
function insideReader(dirs, ctx = {}) {
  const slashes = (p) => String(p).replace(/\\/g, '/');
  const ds = dirs.map((d) => posix.normalize(slashes(d)).replace(/^\.\/|\/+$/g, '')).filter(Boolean);
  const inside = (rel) => {
    const p = posix.normalize(rel);
    return !posix.isAbsolute(p) && p !== '..' && !p.startsWith('../') && ds.some((d) => p === d || p.startsWith(d + '/'));
  };
  const root = ctx.root ? slashes(ctx.root) : null;
  // the shell's folder, relative to the root ('' at the root)
  const base = root && ctx.cwd ? posix.relative(root, posix.resolve(slashes(ctx.cwd))) : null;
  let realRoot;
  // the target relative to the root if it is inside a folder as written, else null
  const asWritten = (path) => {
    const raw = slashes(path);
    // a variable, $( ), backticks (the lexer leaves `$(…)`) or a {a,b} brace list: the real target
    // isn't known, so it counts as outside (fails closed)
    if (/[$`{]/.test(raw)) return null;
    // a glob that can match . or .. (tmp/.?/src and tmp/.*/src are tmp/../src in dash, /bin/sh on
    // Debian and Ubuntu, and in bash before 5.2; an extglob like tmp/@(..)/src): can't be read
    if (raw.split('/').some(globCanMatchDots)) return null;
    // after a cd, or in a folder a wrapper chose, a relative path can't be read
    if (ctx.cwdMoved && !raw.startsWith('/')) return null;
    let rel;
    if (raw.startsWith('/')) {
      if (!root) return null;
      rel = posix.relative(root, raw);
    } else rel = base !== null ? posix.join(base, raw) : raw;
    return inside(rel) ? posix.normalize(rel) : null;
  };
  // with symlinks followed (only in the hook, where ctx.realpath is given)
  const realInside = (abs) => {
    if (realRoot === undefined) realRoot = slashes(ctx.realpath(root)).replace(/\/+$/, '');
    const real = slashes(ctx.realpath(abs));
    return inside(real.startsWith(realRoot + '/') ? real.slice(realRoot.length + 1) : posix.relative(realRoot, real));
  };
  const followed = (rel, raw = rel) => {
    if (!ctx.realpath || !root) return true;
    const parts = slashes(raw).split('/');
    // a `..` after a symlink goes up from where the link points (the kernel's order), and a glob
    // before the last part can reach a symlink: walk the path the way the kernel and the shell would
    if (parts.some((c, i) => c === '..' || (i < parts.length - 1 && /[*?[]/.test(c)))) {
      const ends = physicalPaths(raw.startsWith('/') ? '/' : posix.join(root, base || ''), parts);
      return ends !== null && ends.every(realInside);
    }
    return realInside(posix.join(root, rel));
  };
  // The paths `parts` reaches from `start`, one part at a time: `..` goes up from the real folder
  // (symlinks followed first), and a glob part is matched against the folder's entries, as the
  // shell expands it (a glob that matches nothing stays as written). null past MAX_GLOB_PATHS
  // paths or when a folder can't be listed: it can't tell, so the target counts as outside.
  const physicalPaths = (start, parts) => {
    const readdir = ctx.readdir || readdirSync;
    let curs = [start];
    for (let i = 0; i < parts.length; i++) {
      const c = parts[i];
      if (c === '' || c === '.') continue;
      const next = [];
      for (const cur of curs) {
        if (c === '..') next.push(posix.dirname(slashes(ctx.realpath(cur))));
        else if (/[*?[]/.test(c) && i < parts.length - 1) {
          const dir = slashes(ctx.realpath(cur));
          let names;
          try {
            names = readdir(dir);
          } catch (err) {
            // nothing there (or not a folder): the shell keeps the word as written
            if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) names = [];
            else return null;
          }
          const re = globToRegExp(c);
          const hits = names.filter((n) => re.test(n));
          if (!hits.length) next.push(posix.join(cur, c));
          for (const n of hits) next.push(posix.join(dir, n));
        } else next.push(posix.join(cur, c));
        if (next.length > MAX_GLOB_PATHS) return null;
      }
      curs = next;
    }
    return curs;
  };
  return { asWritten, followed };
}

function rmRf(argv, { outside = [] } = {}, ctx = {}) {
  if (commandName(argv[0]) !== 'rm') return false;
  // GNU rm reads options anywhere before "--", not only before the file names
  const s = scanArgs(argv.slice(1));
  const recursive = s.shorts.has('r') || s.shorts.has('R') || hasLong(s.longs, 'recursive', 1);
  const force = s.shorts.has('f') || hasLong(s.longs, 'force', 1);
  if (!recursive || !force) return false;
  if (!outside.length) return true;
  // "never rm -rf outside tmp/": allowed when every target is in one of the folders (or is the folder)
  if (!s.positionals.length) return true;
  const read = insideReader(outside, argv.cwdMoved ? { ...ctx, cwdMoved: true } : ctx);
  // each distinct target once, read as written first (no file system), so a target outside stops
  // it before any symlink is resolved; then, in the hook, with symlinks followed
  // (a target with `..` or a glob before its last part is walked as written, so it is kept by itself)
  const rels = new Map();
  for (const p of new Set(s.positionals)) {
    const rel = read.asWritten(p);
    if (rel === null) return true;
    const walk = p.replace(/\\/g, '/').split('/').some((c, i, a) => c === '..' || (i < a.length - 1 && /[*?[]/.test(c)));
    rels.set(walk ? `\0${p}` : rel, [rel, walk ? p : rel]);
  }
  return [...rels.values()].some(([rel, raw]) => !read.followed(rel, raw));
}

export const BUILTINS = {
  'force-push': {
    test: forcePush,
    label: 'git push --force',
    describe: 'git push with --force or -f (also combined, like -fu), --mirror or a +refspec, with any git options before push (git -C dir push); --force-with-lease is allowed',
  },
  'rm-rf': {
    test: rmRf,
    label: 'rm -rf',
    describe: 'rm with a recursive flag (-r, -R, --recursive) and a force flag (-f, --force), in any order or spelling (-rf, -Rf, -r -f), including /bin/rm, sudo rm, xargs rm, find -exec rm and sh -c',
  },
  'reset-hard': {
    test: resetHard,
    label: 'git reset --hard',
    describe: 'git reset --hard, with any git options before reset (git -C dir reset --hard)',
  },
  'skip-hooks': {
    test: skipHooks,
    label: '--no-verify',
    describe: 'git commands with --no-verify, git commit -n, a core.hooksPath other than the folder the repo runs its hooks from (with git -C, the repo it points at; after a cd, or with GIT_DIR or GIT_WORK_TREE set, any core.hooksPath), or set from a variable (git -c core.hooksPath=/dev/null, git config core.hooksPath ../x, git --config-env core.hooksPath=VAR), and hook managers switched off for a git command (HUSKY=0, LEFTHOOK=0, SKIP=...)',
  },
};

export const BUILTIN_NAMES = Object.keys(BUILTINS);

/**
 * Does the command line run something one of the bans forbids? bans: [{ name, outside }].
 * ctx: { root, cwd, realpath } for rm-rf's `outside` folders. A line too deeply nested to read
 * completely counts as a violation (fails closed); `tooComplex(command)` tells the caller why.
 */
export function builtinViolation(bans, command, ctx = {}) {
  if (!bans.length) return false;
  const cmds = commandsIn(command);
  if (cmds.tooComplex) return true;
  for (const b of bans) {
    const def = BUILTINS[b.name];
    if (cmds.some((argv) => def.test(argv, b, ctx))) return true;
  }
  return false;
}

/** Did the command line go past the parser's nesting or wrapper limits? */
export function tooComplex(command) {
  return !!commandsIn(command).tooComplex;
}

/** The built-in ban a command written in a rule names (`git push --force` -> force-push), or null. */
export function builtinFor(code) {
  const cmds = commandsIn(code);
  if (cmds.length !== 1) return null;
  return BUILTIN_NAMES.find((n) => BUILTINS[n].test(cmds[0], {})) || null;
}

export function describeBans(bans) {
  return bans.map((b) => BUILTINS[b.name].describe + (b.outside && b.outside.length ? `, unless every target is under ${b.outside.join(' or ')} (a target it can't read, such as one with a variable or a glob that can reach .., counts as outside, and so does every relative target after a cd; in the hook, symlinks are followed, also through a glob or before a ..)` : '')).join('; and ');
}
