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
import { commandsIn, commandName } from './shell.js';

// git options that come before the subcommand and take the next word
const GIT_GLOBAL_ARG = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);

/** { sub, args, configs } for a git command, or null. */
export function gitCommand(argv) {
  if (commandName(argv[0]) !== 'git') return null;
  const configs = [];
  let i = 1;
  while (i < argv.length && argv[i].startsWith('-')) {
    const a = argv[i];
    if (GIT_GLOBAL_ARG.has(a)) {
      if (a === '-c' || a === '--config-env') configs.push(argv[i + 1] ?? '');
      i += 2;
      continue;
    }
    if (a.startsWith('--config-env=')) configs.push(a.slice(13));
    i += 1;
  }
  if (i >= argv.length) return null;
  return { sub: argv[i], args: argv.slice(i + 1), configs };
}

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
  // --force-with-lease and --force-if-includes are the safe forms and are allowed
  return s.shorts.has('f') || s.longs.includes('force') || s.positionals.some((p) => p.startsWith('+'));
}

function resetHard(argv) {
  const g = gitCommand(argv);
  if (!g || g.sub !== 'reset') return false;
  return hasLong(scanArgs(g.args).longs, 'hard', 2);
}

// git -c core.hooksPath=/dev/null turns every hook off
const NO_HOOKS_PATH = /^core\.hookspath=(?:|\/dev\/null|nul)$/i;

function skipHooks(argv) {
  const g = gitCommand(argv);
  if (!g) return false;
  if (g.configs.some((c) => NO_HOOKS_PATH.test(c.trim()))) return true;
  const commit = g.sub === 'commit';
  const s = scanArgs(g.args, commit ? { shortArg: 'mFCct', shortOptional: 'Su', longArg: ['message', 'file', 'reuse-message', 'reedit-message', 'fixup', 'squash', 'author', 'date', 'template', 'cleanup', 'trailer', 'pathspec-from-file'] } : {});
  return hasLong(s.longs, 'no-verify', 7) || (commit && s.shorts.has('n'));
}

function under(path, dir) {
  const p = posix.normalize(String(path).replace(/\\/g, '/'));
  return !p.startsWith('/') && !p.startsWith('../') && p !== '..' && p.startsWith(dir);
}

function rmRf(argv, { outside = [] } = {}) {
  if (commandName(argv[0]) !== 'rm') return false;
  // GNU rm reads options anywhere before "--", not only before the file names
  const s = scanArgs(argv.slice(1));
  const recursive = s.shorts.has('r') || s.shorts.has('R') || hasLong(s.longs, 'recursive', 1);
  const force = s.shorts.has('f') || hasLong(s.longs, 'force', 1);
  if (!recursive || !force) return false;
  if (!outside.length) return true;
  // "never rm -rf outside tmp/": allowed when every target is under one of the folders
  return s.positionals.some((p) => !outside.some((d) => under(p, d)));
}

export const BUILTINS = {
  'force-push': {
    test: forcePush,
    label: 'git push --force',
    describe: 'git push with --force or -f (also combined, like -fu) or a +refspec, with any git options before push (git -C dir push); --force-with-lease is allowed',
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
    describe: 'git commands with --no-verify, git commit -n, and git -c core.hooksPath=/dev/null',
  },
};

export const BUILTIN_NAMES = Object.keys(BUILTINS);

/** Does the command line run something one of the bans forbids? bans: [{ name, outside }] */
export function builtinViolation(bans, command) {
  const cmds = commandsIn(command);
  for (const b of bans) {
    const def = BUILTINS[b.name];
    if (cmds.some((argv) => def.test(argv, b))) return true;
  }
  return false;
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
