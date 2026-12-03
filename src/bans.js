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

// A core.hooksPath that turns hooks off: empty, /dev/null, nul, or any path outside the repo
// (absolute, ~, a variable, or a relative path that leads out with ..), which fails closed.
// Relative paths inside the repo (.githooks, .husky) keep hooks on; in the hook, where the folder
// can be looked at (ctx.exists), only if that folder exists: git reads a relative core.hooksPath
// from the top of the work tree (https://git-scm.com/docs/githooks), and a missing folder runs no hooks.
function hooksOff(value, ctx = {}) {
  const v = String(value).trim();
  if (v === '' || /^(?:\/|~|\$|`|[A-Za-z]:|nul$)/i.test(v) || v.includes('$')) return true;
  const n = posix.normalize(v.replace(/\\/g, '/'));
  if (n === '..' || n.startsWith('../')) return true;
  if (ctx.exists && ctx.root) return ![ctx.root, ctx.cwd].some((d) => d && ctx.exists(posix.join(String(d).replace(/\\/g, '/'), n)));
  return false;
}
const HOOKS_PATH = /^\s*core\.hookspath(?:=(.*))?$/is;
function hooksPathConfig(c, ctx) {
  const m = String(c).match(HOOKS_PATH);
  return m ? hooksOff(m[1] ?? '', ctx) : false;
}

// Environment variables that make a hook manager skip its hooks:
//   husky      HUSKY=0 (v9, https://typicode.github.io/husky/how-to.html), HUSKY_SKIP_HOOKS=1 (v4)
//   lefthook   LEFTHOOK=0 (https://lefthook.dev/usage/envs/LEFTHOOK.html)
//   pre-commit SKIP=<hook ids> (https://pre-commit.com/#temporarily-disabling-hooks)
//   git        GIT_CONFIG_PARAMETERS / GIT_CONFIG_KEY_<n> setting core.hooksPath
const HOOK_RUNNING = new Set(['commit', 'push', 'merge', 'rebase', 'am', 'cherry-pick', 'revert', 'pull', 'checkout', 'switch']);
function envSkipsHooks(env, ctx) {
  const vars = {};
  for (const e of env || []) {
    const i = e.indexOf('=');
    vars[e.slice(0, i).replace(/\+$/, '')] = e.slice(i + 1);
  }
  if (vars.HUSKY !== undefined && /^(?:0|false)$/i.test(vars.HUSKY)) return true;
  if (vars.HUSKY_SKIP_HOOKS !== undefined && vars.HUSKY_SKIP_HOOKS !== '' && vars.HUSKY_SKIP_HOOKS !== '0') return true;
  if (vars.LEFTHOOK !== undefined && /^(?:0|false)$/i.test(vars.LEFTHOOK)) return true;
  if (vars.SKIP) return true;
  if (vars.GIT_CONFIG_PARAMETERS && /core\.hookspath/i.test(vars.GIT_CONFIG_PARAMETERS)) return true;
  for (const [k, v] of Object.entries(vars)) {
    const n = k.match(/^GIT_CONFIG_KEY_(\d+)$/);
    if (n && /^core\.hookspath$/i.test(v) && hooksOff(vars[`GIT_CONFIG_VALUE_${n[1]}`] ?? '', ctx)) return true;
  }
  return false;
}

function skipHooks(argv, ban, ctx = {}) {
  const g = gitCommand(argv);
  if (!g) return false;
  if (g.configs.some((c) => hooksPathConfig(c, ctx))) return true;
  // --config-env core.hooksPath=VAR: the path is in a variable rulecop can't read, so it fails closed
  if (g.configEnvs.some((c) => /^\s*core\.hookspath=/i.test(c))) return true;
  if (HOOK_RUNNING.has(g.sub) && envSkipsHooks(argv.env, ctx)) return true;
  if (g.sub === 'config') {
    // git config [--local|--global] core.hooksPath /dev/null
    const pos = scanArgs(g.args, { shortArg: 'f', longArg: ['file', 'blob', 'type', 'default', 'comment'] }).positionals;
    const k = pos.findIndex((p) => /^core\.hookspath$/i.test(p));
    if (k !== -1 && pos[k + 1] !== undefined && hooksOff(pos[k + 1], ctx)) return true;
  }
  const commit = g.sub === 'commit';
  const s = scanArgs(g.args, commit ? { shortArg: 'mFCct', shortOptional: 'Su', longArg: ['message', 'file', 'reuse-message', 'reedit-message', 'fixup', 'squash', 'author', 'date', 'template', 'cleanup', 'trailer', 'pathspec-from-file'] } : {});
  return hasLong(s.longs, 'no-verify', 7) || (commit && s.shorts.has('n'));
}

// Is `path` (as written in an rm command) inside folder `dir` of the repo? Relative paths are read
// from the shell's cwd when known (else the repo root), absolute ones against the repo root; with
// ctx.realpath (the hook), the target after following symlinks has to be inside too.
function under(path, dir, ctx = {}) {
  const d = posix.normalize(String(dir).replace(/\\/g, '/')).replace(/^\.\/|\/+$/g, '');
  const raw = String(path).replace(/\\/g, '/');
  // a variable, $( ), backticks (the lexer leaves `$(…)`) or a {a,b} brace list: the real target
  // isn't known, so it counts as outside (fails closed)
  if (/[$`{]/.test(raw)) return false;
  // after a cd, or in a folder a wrapper chose, a relative path can't be read
  if (ctx.cwdMoved && !raw.startsWith('/')) return false;
  const root = ctx.root ? String(ctx.root).replace(/\\/g, '/') : null;
  const inside = (rel) => {
    const p = posix.normalize(rel);
    return !!d && !posix.isAbsolute(p) && p !== '..' && !p.startsWith('../') && (p === d || p.startsWith(d + '/'));
  };
  let rel;
  if (raw.startsWith('/')) {
    if (!root) return false;
    rel = posix.relative(root, raw);
  } else if (root && ctx.cwd) {
    rel = posix.relative(root, posix.resolve(String(ctx.cwd).replace(/\\/g, '/'), raw));
  } else rel = raw;
  if (!inside(rel)) return false;
  if (ctx.realpath && root) {
    const real = String(ctx.realpath(posix.join(root, rel))).replace(/\\/g, '/');
    const realRoot = String(ctx.realpath(root)).replace(/\\/g, '/');
    if (!inside(posix.relative(realRoot, real))) return false;
  }
  return true;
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
  const c = argv.cwdMoved ? { ...ctx, cwdMoved: true } : ctx;
  return !s.positionals.length || s.positionals.some((p) => !outside.some((d) => under(p, d, c)));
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
    describe: 'git commands with --no-verify, git commit -n, a core.hooksPath outside the repo or set from a variable (git -c core.hooksPath=/dev/null, git config core.hooksPath ../x, git --config-env core.hooksPath=VAR), and hook managers switched off for a git command (HUSKY=0, LEFTHOOK=0, SKIP=...)',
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
  return bans.map((b) => BUILTINS[b.name].describe + (b.outside && b.outside.length ? `, unless every target is under ${b.outside.join(' or ')}` : '')).join('; and ');
}
