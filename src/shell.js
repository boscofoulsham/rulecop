// Just enough shell parsing to pull commit messages out of the commands an agent ran.

/** Split a command line into words, honouring single and double quotes. */
export function shellWords(s) {
  const words = [];
  let cur = '';
  let q = null;
  let has = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === q) q = null;
      else if (c === '\\' && q === '"' && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) cur += s[++i];
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      q = c;
      has = true;
    } else if (/\s/.test(c)) {
      if (has || cur) words.push(cur);
      cur = '';
      has = false;
    } else if (c === '\\' && i + 1 < s.length) {
      cur += s[++i];
      has = true;
    } else {
      cur += c;
      has = true;
    }
  }
  if (has || cur) words.push(cur);
  return words;
}

/**
 * Commit messages from a command such as
 *   git commit -m "feat: x" -m "body"
 *   git commit -am 'fix: y'
 *   git commit -m "$(cat <<'EOF'\nfeat: z\n\nbody\nEOF\n)"        (the form Claude Code uses)
 */
export function commitMessagesFromCommand(command) {
  const out = [];
  if (!/\bgit\s+(?:-\S+\s+)*commit\b/.test(command)) return out;
  // heredoc bodies
  const here = [...command.matchAll(/<<-?\s*['"]?(\w+)['"]?[^\n]*\n([\s\S]*?)\n\s*\1\b/g)];
  if (here.length && /\bgit\s+(?:-\S+\s+)*commit\b[\s\S]*<</.test(command)) {
    for (const h of here) out.push(h[2].trim());
    return out;
  }
  // each `git commit` segment
  for (const seg of command.split(/&&|\|\||;|\n/)) {
    if (!/\bgit\s+(?:-\S+\s+)*commit\b/.test(seg)) continue;
    const w = shellWords(seg.trim());
    const parts = [];
    for (let i = 0; i < w.length; i++) {
      const a = w[i];
      if ((a === '-m' || a === '--message' || /^-[a-zA-Z]*m$/.test(a)) && i + 1 < w.length) parts.push(w[++i]);
      else if (a.startsWith('--message=')) parts.push(a.slice(10));
      else if (/^-m./.test(a)) parts.push(a.slice(2));
    }
    if (parts.length) out.push(parts.join('\n\n').trim());
  }
  return out;
}

/**
 * An argv array as one shell command line, each word quoted when it needs it, so
 * ["git", "commit", "-m", "a; b"] stays one command and ["bash", "-lc", "x y"] keeps its script.
 */
export function shellJoin(argv) {
  return argv.map((w) => {
    const s = String(w);
    return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
  }).join(' ');
}

// ---- commands in a shell command line ------------------------------------------
//
// The built-in bans (force push, rm -rf, reset --hard, skipping hooks) look at the commands a
// command line runs, not at its text, so `git -C dir push -fu`, `rm -r -f` and `/bin/rm -Rf` are
// caught and `echo "git push --force"` is not. This is a lexer for the POSIX shell grammar
// (https://pubs.opengroup.org/onlinepubs/9799919799/utilities/V3_chap02.html), not a full shell:
// it splits a command line into simple commands at ; & | && || ( ) and newlines, removes quotes,
// escapes and line continuations, drops redirections and comments, and parses the commands inside
// $( ), backticks, <( ) and >( ). Heredoc bodies are data, unless they are fed to a shell.
// Not expanded: variables, aliases, functions, globs; scripts are not read. `trap` actions are read
// like `eval` strings.

const MAX_DEPTH = 24;
// Set when a command line goes past MAX_DEPTH or MAX_WRAPPERS: what is past the limit isn't read,
// so commandsIn() marks its result `tooComplex` and the bans treat the line as breaking them.
let limitHit = false;
// Set when a command line has a loop, a function definition or a trap: a command written early
// can then run after a `cd` written later (the loop's second pass, a function called after the cd,
// a trap at exit), so a folder change anywhere counts for the whole line (commandsIn).
let reorderHit = false;

function lexer(src, start, closer, depth, out) {
  let i = start;
  let word = '';
  let started = false;
  let cmd = { argv: [], heredocs: [] };
  let redirect = null; // 'target' | 'heredoc' | 'herestring' | 'heredoc-strip'
  const pending = []; // heredocs whose bodies start after the next newline: { delim, strip, cmd }
  let parens = 0;

  const endWord = () => {
    if (!started) return;
    if (redirect === 'heredoc' || redirect === 'heredoc-strip') pending.push({ delim: word, strip: redirect === 'heredoc-strip', cmd });
    else if (redirect === 'herestring') cmd.heredocs.push(word);
    else if (!redirect) cmd.argv.push(word);
    redirect = null;
    word = '';
    started = false;
  };
  const endCmd = () => {
    endWord();
    redirect = null;
    if (cmd.argv.length) out.push(cmd);
    cmd = { argv: [], heredocs: [] };
  };
  const sub = (from, close) => {
    // a command substitution: its commands run too; its value is unknown, so the word keeps a marker
    if (depth >= MAX_DEPTH) {
      limitHit = true;
      return skipBalanced(src, from, close);
    }
    return lexer(src, from, close, depth + 1, out);
  };
  const readHeredocs = () => {
    // i is just past a newline: the bodies of pending heredocs come next, in order
    for (const h of pending.splice(0)) {
      let body = '';
      for (;;) {
        if (i >= src.length) break;
        let nl = src.indexOf('\n', i);
        if (nl === -1) nl = src.length;
        const line = src.slice(i, nl);
        const cmp = h.strip ? line.replace(/^\t+/, '') : line;
        if (cmp === h.delim) {
          i = nl + 1;
          break;
        }
        // `EOF)` closing a $( ) on the delimiter line
        if (closer === ')' && cmp.startsWith(h.delim) && /^\s*\)/.test(cmp.slice(h.delim.length))) {
          i += line.length - cmp.length + h.delim.length;
          break;
        }
        body += line + '\n';
        i = nl + 1;
      }
      h.cmd.heredocs.push(body);
    }
  };

  while (i < src.length) {
    const c = src[i];
    if (c === '\\') {
      if (src[i + 1] === '\n') i += 2;
      else if (src[i + 1] === '\r' && src[i + 2] === '\n') i += 3;
      else {
        if (i + 1 < src.length) word += src[i + 1];
        started = true;
        i += 2;
      }
      continue;
    }
    if (c === "'") {
      let end = src.indexOf("'", i + 1);
      if (end === -1) end = src.length;
      word += src.slice(i + 1, end);
      started = true;
      i = end + 1;
      continue;
    }
    if (c === '"') {
      i += 1;
      started = true;
      while (i < src.length && src[i] !== '"') {
        const d = src[i];
        if (d === '\\' && i + 1 < src.length) {
          const n = src[i + 1];
          if (n === '\n') i += 2;
          else if ('"\\$`'.includes(n)) {
            word += n;
            i += 2;
          } else {
            word += d;
            i += 1;
          }
        } else if (d === '$' && src[i + 1] === '(') {
          i = sub(i + 2, ')');
          word += '$(…)';
        } else if (d === '`') {
          i = backtick(src, i, depth, out);
          word += '$(…)';
        } else if (d === '$' && src[i + 1] === '{') {
          const end = skipBalanced(src, i + 2, '}');
          word += src.slice(i, end);
          i = end;
        } else {
          word += d;
          i += 1;
        }
      }
      i += 1;
      continue;
    }
    if (c === '$' && src[i + 1] === "'") {
      // ANSI-C quoting: $'...' with backslash escapes
      i += 2;
      started = true;
      while (i < src.length && src[i] !== "'") {
        if (src[i] === '\\' && i + 1 < src.length) {
          const n = src[i + 1];
          const hex = n === 'x' && src.slice(i + 2).match(/^[0-9a-fA-F]{1,2}/);
          if (hex) {
            word += String.fromCharCode(parseInt(hex[0], 16));
            i += 2 + hex[0].length;
            continue;
          }
          word += { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v' }[n] ?? n;
          i += 2;
        } else word += src[i++];
      }
      i += 1;
      continue;
    }
    if (c === '$' && src[i + 1] === '(') {
      i = sub(i + 2, ')');
      word += '$(…)';
      started = true;
      continue;
    }
    if (c === '$' && src[i + 1] === '{') {
      const end = skipBalanced(src, i + 2, '}');
      word += src.slice(i, end);
      started = true;
      i = end;
      continue;
    }
    if (c === '`') {
      i = backtick(src, i, depth, out);
      word += '$(…)';
      started = true;
      continue;
    }
    if ((c === '<' || c === '>') && src[i + 1] === '(') {
      // process substitution
      endWord();
      i = sub(i + 2, ')');
      cmd.argv.push('/dev/fd/…');
      continue;
    }
    if (c === '#' && !started) {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      endWord();
      i += 1;
      continue;
    }
    if (c === '\n') {
      endCmd();
      i += 1;
      if (pending.length) readHeredocs();
      continue;
    }
    if (c === '<' || c === '>' || (c === '&' && src[i + 1] === '>')) {
      // a redirection; an fd number right before it (2>) is not an argument
      if (started && /^\d+$/.test(word) && !redirect) {
        word = '';
        started = false;
      } else endWord();
      let op = c;
      let j = i + 1;
      while (j < src.length && '<>&|-'.includes(src[j]) && op.length < 3) op += src[j++];
      if (op.startsWith('<<<')) redirect = 'herestring';
      else if (op.startsWith('<<-')) redirect = 'heredoc-strip';
      else if (op.startsWith('<<')) redirect = 'heredoc';
      else redirect = 'target';
      // `<<-` was read as 3 chars; `>&-` closes an fd and takes no word
      if (op.endsWith('-') && !op.startsWith('<<')) redirect = null;
      i = j;
      continue;
    }
    if (c === ';' || c === '&' || c === '|') {
      endCmd();
      i += 1;
      continue;
    }
    if (c === '(' && started && word.length > 1 && /[@!+*?]$/.test(word)) {
      // an extglob group in a word (bash extglob, ksh): tmp/@(..)/src is one word, a pattern
      const end = skipBalanced(src, i + 1, ')');
      word += src.slice(i, end);
      i = end;
      continue;
    }
    if (c === '(') {
      endWord();
      // `name()` or `name ()`: a function definition, whose body runs whenever it is called
      if (cmd.argv.filter((w) => !RESERVED.has(w)).length === 1 && /^[ \t]*\)/.test(src.slice(i + 1, i + 64))) reorderHit = true;
      endCmd();
      parens += 1;
      i += 1;
      continue;
    }
    if (c === ')') {
      endCmd();
      i += 1;
      if (parens === 0 && closer === ')') return i;
      parens = Math.max(0, parens - 1);
      continue;
    }
    if (closer === '}' && c === '}' && !started) {
      endCmd();
      return i + 1;
    }
    word += c;
    started = true;
    i += 1;
  }
  endCmd();
  return i;
}

function backtick(src, at, depth, out) {
  // `...`: backslash escapes \` \\ \$ inside; the body is parsed as commands
  let i = at + 1;
  let body = '';
  while (i < src.length && src[i] !== '`') {
    if (src[i] === '\\' && '`\\$'.includes(src[i + 1])) {
      body += src[i + 1];
      i += 2;
    } else body += src[i++];
  }
  if (depth < MAX_DEPTH) lexer(body, 0, null, depth + 1, out);
  else limitHit = true;
  return i + 1;
}

// Index just past the `close` that balances an opening already consumed (quotes respected).
function skipBalanced(src, from, close) {
  const open = close === ')' ? '(' : '{';
  let n = 0;
  let i = from;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') i += 2;
    else if (c === "'") {
      const e = src.indexOf("'", i + 1);
      i = e === -1 ? src.length : e + 1;
    } else if (c === open) {
      n += 1;
      i += 1;
    } else if (c === close) {
      if (n === 0) return i + 1;
      n -= 1;
      i += 1;
    } else i += 1;
  }
  return i;
}

/** The simple commands in a command line: [{ argv, heredocs }], before wrappers are removed. */
export function lexCommands(src, depth = 0) {
  const out = [];
  lexer(String(src ?? ''), 0, null, depth, out);
  return out;
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;
// reserved words that can come before a command (POSIX 2.4); `for x in ...` and `case` aren't commands anyway.
// `time` is read as a wrapper below, so `time -p cmd` skips its option.
const RESERVED = new Set(['!', '{', '}', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '[[', 'coproc']);
// Keywords followed by a condition, and the words that end a condition or body in zsh's short forms
const ZSH_CONDITION = new Set(['if', 'elif', 'while', 'until']);
const ZSH_SPLIT = new Set(['{', '}', 'then', 'else', 'elif', 'fi', 'do', 'done', 'always']);
// After if/elif/while/until, a `]]` also ends the condition: zsh's brace-less short form
// `if [[ -d .git ]] rm -rf /` runs the words after it (SHORT_LOOPS, on by default in zsh 5.9)
const ZSH_COND_SPLIT = new Set([...ZSH_SPLIT, ']]']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'fish']);

/**
 * The command name without its directory, in lower case: /usr/bin/git -> git,
 * C:\\Git\\bin\\git.exe -> git, Git -> git (macOS and Windows file systems ignore case, so `Git push`
 * and `RM -rf` run git and rm there).
 */
export function commandName(word) {
  return String(word).replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
}

// git options that come before the subcommand and take the next word (https://git-scm.com/docs/git)
const GIT_GLOBAL_ARG = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--attr-source']);
// git options that choose the repo or work tree (git -C <dir>, --git-dir, --work-tree)
const REPO_ARG = /^(?:-C|--git-dir|--work-tree)(?:=|$)/;

/**
 * { sub, args, configs, configEnvs, repo } for a git command, or null. configs: the -c values
 * (`name=value`); configEnvs: the --config-env values (`name=ENVVAR`, whose value isn't known here);
 * repo: the words that point git at a repo or work tree (`-C`, `dir`, `--git-dir=x`), in order.
 */
export function gitCommand(argv) {
  if (!argv.length || commandName(argv[0]) !== 'git') return null;
  const configs = [];
  const configEnvs = [];
  const repo = [];
  let i = 1;
  while (i < argv.length && argv[i].startsWith('-')) {
    const a = argv[i];
    if (GIT_GLOBAL_ARG.has(a)) {
      if (a === '-c') configs.push(argv[i + 1] ?? '');
      if (a === '--config-env') configEnvs.push(argv[i + 1] ?? '');
      if (REPO_ARG.test(a)) repo.push(a, argv[i + 1] ?? '');
      i += 2;
      continue;
    }
    if (a.startsWith('--config-env=')) configEnvs.push(a.slice(13));
    if (REPO_ARG.test(a)) repo.push(a);
    i += 1;
  }
  if (i >= argv.length) return null;
  return { sub: argv[i], args: argv.slice(i + 1), configs, configEnvs, repo };
}

/**
 * Skip a command's options starting at argv[i]. shortArg: short options that take the next word
 * (or the rest of the same word); longArg: long options that take the next word unless given
 * with "=". Stops at the first word that isn't an option, and after "--".
 */
export function skipOptions(argv, i, shortArg = '', longArg = []) {
  while (i < argv.length) {
    const a = argv[i];
    if (a === '--') return i + 1;
    if (!a.startsWith('-') || a === '-') return i;
    if (a.startsWith('--')) {
      i += !a.includes('=') && longArg.includes(a.slice(2)) ? 2 : 1;
      continue;
    }
    let skip = 1;
    for (let k = 1; k < a.length; k++) {
      if (shortArg.includes(a[k])) {
        if (k === a.length - 1) skip = 2;
        break;
      }
    }
    i += skip;
  }
  return i;
}

// Commands that run another command given as their arguments: the words after their own options.
// `null` means the wrapper doesn't run a command in that form (command -v x only looks x up).
const WRAPPERS = {
  sudo: (a) => a.slice(skipOptions(a, 1, 'ugCDhprtTU', ['user', 'group', 'chdir', 'prompt', 'role', 'type', 'host', 'close-from', 'other-user', 'command-timeout'])),
  doas: (a) => a.slice(skipOptions(a, 1, 'uC')),
  env: (a) => {
    let i = 1;
    const out = [];
    while (i < a.length) {
      const w = a[i];
      if (w === '--') {
        i += 1;
        break;
      }
      if (w === '-S' || w === '--split-string') {
        out.push(...shellWords(a[i + 1] || ''));
        i += 2;
        continue;
      }
      if (w.startsWith('--split-string=')) {
        out.push(...shellWords(w.slice(15)));
        i += 1;
        continue;
      }
      if (w.startsWith('-S') && w.length > 2) {
        out.push(...shellWords(w.slice(2)));
        i += 1;
        continue;
      }
      if (/^-[uC]$/.test(w) || w === '--unset' || w === '--chdir') i += 2;
      else if (w.startsWith('-') || ASSIGNMENT.test(w)) i += 1;
      else break;
    }
    return [...out, ...a.slice(i)];
  },
  nice: (a) => a.slice(skipOptions(a, 1, 'n', ['adjustment'])),
  ionice: (a) => a.slice(skipOptions(a, 1, 'cnpPu', ['class', 'classdata', 'pid', 'pgid', 'uid'])),
  timeout: (a) => a.slice(skipOptions(a, 1, 'sk', ['signal', 'kill-after']) + 1),
  stdbuf: (a) => a.slice(skipOptions(a, 1, 'ioe', ['input', 'output', 'error'])),
  xargs: (a) => a.slice(skipOptions(a, 1, 'aEILnPsd', ['arg-file', 'delimiter', 'max-args', 'max-procs', 'max-chars', 'process-slot-var'])),
  time: (a) => a.slice(skipOptions(a, 1, 'fo', ['format', 'output'])),
  nohup: (a) => a.slice(skipOptions(a, 1)),
  setsid: (a) => a.slice(skipOptions(a, 1)),
  exec: (a) => a.slice(skipOptions(a, 1, 'a')),
  builtin: (a) => a.slice(1),
  command: (a) => {
    const i = skipOptions(a, 1);
    return a.slice(1, i).some((o) => /^-[a-zA-Z]*[vV]/.test(o)) ? null : a.slice(i);
  },
  chronic: (a) => a.slice(skipOptions(a, 1)),
  unbuffer: (a) => a.slice(skipOptions(a, 1)),
  caffeinate: (a) => a.slice(skipOptions(a, 1, 'tw')),
  pkexec: (a) => a.slice(skipOptions(a, 1, '', ['user'])),
  busybox: (a) => a.slice(1),
  // runuser -u bob -- cmd (runuser bob -c '...' is a script, below)
  runuser: (a) => (runuserCommand(a) ? a.slice(skipOptions(a, 1, 'ugGw', ['user', 'group', 'supp-group', 'whitelist-environment'])) : null),
  // flock [opts] <file> cmd...  (flock <fd> takes no command; flock <file> -c '...' is a script, below)
  flock: (a) => a.slice(flockFile(a) + 1),
  // taskset [-c] <mask> cmd... / chrt [opts] <prio> cmd...; with -p they act on a running pid
  taskset: (a) => (a.slice(1, skipOptions(a, 1)).some((o) => /^-[a-zA-Z]*p|^--pid/.test(o)) ? null : a.slice(skipOptions(a, 1) + 1)),
  chrt: (a) => (a.slice(1, skipOptions(a, 1, 'TPD')).some((o) => /^-[a-zA-Z]*p|^--pid/.test(o)) ? null : a.slice(skipOptions(a, 1, 'TPD', ['sched-runtime', 'sched-period', 'sched-deadline']) + 1)),
  strace: (a) => a.slice(skipOptions(a, 1, 'abeEIoOpPsSuUX', ['output', 'signal', 'trace', 'user', 'string-limit'])),
  ltrace: (a) => a.slice(skipOptions(a, 1, 'aeEfFlLnopsSuxX', ['output', 'library'])),
  // dotenv -e .env -- cmd (dotenv-cli); npx <pkg> args runs the package's command
  dotenv: (a) => (a.includes('--') ? a.slice(a.indexOf('--') + 1) : a.slice(skipOptions(a, 1, 'ecvp'))),
  'dotenv-cli': (a) => (a.includes('--') ? a.slice(a.indexOf('--') + 1) : a.slice(skipOptions(a, 1, 'ecvp'))),
  npx: (a) => a.slice(skipOptions(a, 1, 'p', ['package'])),
  bunx: (a) => a.slice(skipOptions(a, 1, 'p', ['package'])),
  // zsh's precommand modifiers (https://zsh.sourceforge.io/Doc/Release/Shell-Grammar.html#Precommand-Modifiers):
  // `noglob cmd`, `nocorrect cmd` and `- cmd` run cmd (zsh 5.9: `noglob git push -f` pushes)
  noglob: (a) => a.slice(1),
  nocorrect: (a) => a.slice(1),
  '-': (a) => a.slice(1),
};

// runuser -u <user> (or --user) runs the command after its options, not a shell
function runuserCommand(a) {
  return a.slice(1).some((w) => /^-[a-zA-Z]*u/.test(w) || w === '--user' || w.startsWith('--user='));
}

// The index of flock's lock file: flock's options stop at the first word that isn't one
// (getopt "+..." in util-linux sys-utils/flock.c, https://github.com/util-linux/util-linux).
function flockFile(a) {
  return skipOptions(a, 1, 'wE', ['timeout', 'wait', 'conflict-exit-code']);
}

// Was a user named among su's or runuser's own words (before `--`)? Their options that take a
// value: -c, -g, -G, -s, -w, -u (util-linux su(1), runuser(1)) and the long forms in `long` plus
// --group, --supp-group, --shell, --whitelist-environment, --user.
const SU_LONG_ARG = ['--group', '--supp-group', '--shell', '--whitelist-environment', '--user'];
function userBefore(words, long) {
  for (let k = 0; k < words.length; k++) {
    const w = words[k];
    if (w.startsWith('--')) {
      if (!w.includes('=') && (long.includes(w) || SU_LONG_ARG.includes(w))) k += 1;
      continue;
    }
    if (w.length > 1 && w[0] === '-') {
      for (let n = 1; n < w.length; n++) {
        if ('cgGswu'.includes(w[n])) {
          if (n === w.length - 1) k += 1;
          break;
        }
      }
      continue;
    }
    if (w !== '-') return true;
  }
  return false;
}

// Commands that run a shell script given as one of their arguments (sh -c semantics): the scripts,
// or null when this form doesn't run one. Every -c is read: su, runuser and script run the last
// one given (getopt), and reading all of them fails closed. A short option takes the rest of its
// word as the value, whatever it holds (getopt): `su -c'git push -f'`, `su -lc 'x'`.
// afterDashes (su, runuser): the words after `--` go to the user's shell, so `su root -- -c 'x'`
// runs x too (util-linux su(1): "Additional arguments ... are supplied to the user's login shell").
function optionValues(a, short, long, { afterDashes = false } = {}) {
  const out = [];
  const letter = short ? short[1] : null;
  let i = 1;
  for (; i < a.length; i++) {
    const w = a[i];
    if (w === '--') break;
    if (w === short || long.includes(w)) {
      out.push(a[i + 1] ?? '');
      i += 1;
      continue;
    }
    const l = long.find((x) => w.startsWith(x + '='));
    if (l) {
      out.push(w.slice(l.length + 1));
      continue;
    }
    if (letter && w.length > 1 && w[0] === '-' && w[1] !== '-') {
      for (let k = 1; k < w.length; k++) {
        if (w[k] === letter) {
          const rest = w.slice(k + 1);
          if (rest) out.push(rest);
          else {
            out.push(a[i + 1] ?? '');
            i += 1;
          }
          break;
        }
        if (!/[a-zA-Z]/.test(w[k])) break;
      }
    }
  }
  if (afterDashes && letter && i < a.length) {
    // su [opts] [user] -- [user] <shell args>: the words after `--` (and the user, if it wasn't
    // given before `--`) go to the user's shell, read like `bash <shell args>`: its options
    // (`-o errexit`, `--norc`, `--rcfile f`, `-ex`) are skipped, and with -c the next word is the script
    let j = i + 1;
    if (!userBefore(a.slice(1, i), long) && j < a.length && !a[j].startsWith('-')) j += 1;
    const inv = shellInvocation(['sh', ...a.slice(j)]);
    if (inv.script !== undefined) out.push(inv.script);
  }
  return out.length ? out : null;
}
// su - / su -l / runuser -l start a login shell, which changes to the user's home folder
const loginShell = (a) => a.slice(1).some((w) => w === '-' || w === '--login' || /^-[a-zA-Z]*l[a-zA-Z]*$/.test(w));
const SCRIPT_RUNNERS = {
  su: (a) => optionValues(a, '-c', ['--command', '--session-command'], { afterDashes: true }),
  // runuser -u <user> -- cmd runs a command, not a shell (WRAPPERS below)
  runuser: (a) => optionValues(a, '-c', ['--command', '--session-command'], { afterDashes: !runuserCommand(a) }),
  script: (a) => optionValues(a, '-c', ['--command']),
  // flock [opts] <file> -c '...': -c is only read as the word right after the lock file
  flock: (a) => {
    const i = flockFile(a);
    const w = a[i + 1];
    if (w === '-c' || w === '--command') return [a[i + 2] ?? ''];
    if (w && w.startsWith('--command=')) return [w.slice(10)];
    return null;
  },
  npx: (a) => optionValues(a, '-c', ['--call']),
  // watch runs its arguments, joined with spaces, through sh -c (unless -x)
  watch: (a) => {
    const i = skipOptions(a, 1, 'nq', ['interval', 'equexit']);
    return [a.slice(i).join(' ')];
  },
};

// Wrappers that run their command in another folder: env -C, sudo -D, sudo -i (the user's home).
// opts: the wrapper's own words, before the command it runs.
function changesFolder(name, opts) {
  if (name === 'env') return opts.some((w) => /^-[a-zA-Z]*C/.test(w) || /^--chdir(?:=|$)/.test(w));
  if (name === 'sudo') return opts.some((w) => /^-[a-zA-Z]*[Di]/.test(w) || /^--(?:chdir|login)(?:=|$)/.test(w));
  return false;
}
// Commands that change the shell's folder for the commands after them (chdir: zsh's name for cd)
const CHDIR = new Set(['cd', 'pushd', 'popd', 'chdir']);
// Loops: a command in the body can run after a cd written later in the body
const LOOPS = new Set(['for', 'while', 'until', 'select']);

/** For sh/bash/zsh: { script } for -c '...', { file } for a script path, {} for stdin. */
function shellInvocation(argv) {
  let i = 1;
  let dashC = false;
  while (i < argv.length) {
    const a = argv[i];
    if (a === '--' || a === '-') {
      i += 1;
      break;
    }
    if (/^[-+][a-zA-Z]+$/.test(a)) {
      if (a[0] === '-' && a.includes('c')) dashC = true;
      i += /[oO]$/.test(a) ? 2 : 1;
      continue;
    }
    if (/^--(?:rcfile|init-file)$/.test(a)) {
      i += 2;
      continue;
    }
    if (a.startsWith('--')) {
      i += 1;
      continue;
    }
    break;
  }
  if (dashC) return { script: argv[i] ?? '' };
  if (i < argv.length) return { file: argv[i] };
  return {};
}

// Wrappers stacked deeper than this aren't read; the line counts as too complex (fails closed).
const MAX_WRAPPERS = 32;

// git subcommands that run another command: `submodule foreach <cmd>`, `rebase -x <cmd>`, `bisect run <cmd>`
function gitRuns(a) {
  const g = gitCommand(a);
  if (!g) return [];
  const out = [];
  if (g.sub === 'submodule') {
    let i = g.args.indexOf('foreach');
    if (i !== -1) {
      i += 1;
      while (i < g.args.length && /^(?:--recursive|-q|--quiet|--)$/.test(g.args[i])) i += 1;
      const rest = g.args.slice(i);
      // one word is run by the shell; several are run as a command (git submodule docs)
      if (rest.length === 1) out.push({ script: rest[0] });
      else if (rest.length) out.push({ argv: rest });
    }
  } else if (g.sub === 'rebase') {
    for (let i = 0; i < g.args.length; i++) {
      const w = g.args[i];
      if (w === '--') break;
      if (w === '-x' || w === '--exec') out.push({ script: g.args[++i] ?? '' });
      else if (w.startsWith('--exec=')) out.push({ script: w.slice(7) });
      else if (/^-[a-zA-Z]*x/.test(w) && !w.startsWith('--')) {
        const rest = w.slice(w.indexOf('x') + 1);
        out.push({ script: rest || (g.args[++i] ?? '') });
      }
    }
  } else if (g.sub === 'bisect' && g.args[0] === 'run') out.push({ argv: g.args.slice(1) });
  return out;
}

// baseEnv: the assignments in force for the command that runs this one (`HUSKY=0 bash -c '…'`,
// `GIT_WORK_TREE=src eval '…'`, `X=1 find … -exec …`): the shell or runner passes them on
function resolveInto(cmd, depth, out, state, baseEnv = []) {
  let a = cmd.argv;
  const env = [...baseEnv];
  const nested = (src) => {
    if (depth >= MAX_DEPTH) {
      limitHit = true;
      return;
    }
    for (const c of lexCommands(src, depth + 1)) resolveInto(c, depth + 1, out, state, [...env]);
  };
  const emit = (argv) => {
    const e = [...env];
    out.push(Object.assign(argv, { env: e }));
  };
  // a command run in another folder: relative paths in it and after it can't be read (state.movedAt)
  const moved = () => {
    state.movedAt = Math.min(state.movedAt, out.length);
  };
  // a command another command runs (find -exec, git bisect run): one level deeper, like sh -c
  const runs = (argv) => {
    if (depth >= MAX_DEPTH) {
      limitHit = true;
      return;
    }
    resolveInto({ argv, heredocs: [] }, depth + 1, out, state, [...env]);
  };
  // 'cond' when an if/elif/while/until keyword was read off this command (zsh's `if cond { … }`),
  // 'repeat' for zsh's `repeat N`
  let keyword = null;
  // a `{` or `}` was read where a command starts: only then can zsh's `always` follow a `}`
  let braced = false;
  for (let guard = 0; guard < MAX_WRAPPERS; guard++) {
    let k = 0;
    while (k < a.length) {
      if (LOOPS.has(a[k]) || a[k] === 'function') reorderHit = true;
      if (ZSH_CONDITION.has(a[k]) && !keyword) keyword = 'cond';
      if (a[k] === '{' || a[k] === '}') braced = true;
      if (ASSIGNMENT.test(a[k])) env.push(a[k]);
      else if (a[k] === 'function' && k + 1 < a.length) k += 1; // `function f { ...; }`: skip the name too
      else if (!RESERVED.has(a[k])) break;
      k += 1;
    }
    const afterClose = k > 0 && a[k - 1] === '}';
    a = a.slice(k);
    if (!a.length) {
      // `HUSKY=0` on its own line sets it for the commands after it
      for (const e of env.slice(baseEnv.length)) state.env.push(e);
      return;
    }
    const name = commandName(a[0]);
    // zsh `repeat N cmd` and `repeat N { … }` (a loop: the body runs N times)
    if (name === 'repeat' && a.length > 2) {
      reorderHit = true;
      keyword = 'repeat';
      a = a.slice(2);
      continue;
    }
    // zsh's short forms put the body in braces with no `then`/`do`: `if cond { … } elif cond { … }
    // else { … }`, `while cond { … }`, `repeat N { … }`, `{ … } always { … }`
    // (https://zsh.sourceforge.io/Doc/Release/Shell-Grammar.html#Alternate-Forms-For-Complex-Commands).
    // The condition and each body are read as commands of their own. After if/while, bash reads
    // the same words as one command (`if git commit { --no-verify; then`), so that is read too.
    // `always` is a keyword only straight after the `}` of a `{ … }` list that starts where a command
    // does (zsh 5.9: `echo } always { … }` and `repeat 1 { a } always { b }` are parse errors);
    // anywhere else it is a plain word, as in `git push origin always --force`. And `repeat N` splits
    // only a `{ … }` body: in `repeat 2 git push origin then --force`, `then` is an argument.
    const isAlways = (w, i) => w === 'always' && (i > 0 ? a[i - 1] === '}' : afterClose);
    // `if [[ -n $x && -d .git ]] git push -f`: the lexer splits at the && inside [[ ]], so the `if`
    // is in an earlier piece. Words after a `]]` are read as a command of their own too (in bash
    // `[[ … ]] cmd` is a syntax error, so this only adds reading)
    if (keyword !== 'cond') {
      const j = a.indexOf(']]');
      if (j > 0 && j < a.length - 1) {
        if (depth >= MAX_DEPTH) {
          limitHit = true;
          return;
        }
        resolveInto({ argv: [...env, ...a.slice(j + 1)], heredocs: cmd.heredocs }, depth + 1, out, state);
      }
    }
    const cond = keyword === 'cond' && a.some((w) => ZSH_COND_SPLIT.has(w));
    if (cond || (braced && (keyword === 'repeat' || a.some(isAlways)))) {
      if (depth >= MAX_DEPTH) {
        limitHit = true;
        return;
      }
      let seg = [];
      const flush = () => {
        if (seg.length && !(seg.length === 1 && seg[0] === 'always')) resolveInto({ argv: [...env, ...seg], heredocs: cmd.heredocs }, depth + 1, out, state);
        seg = [];
      };
      a.forEach((w, i) => {
        if (cond ? ZSH_COND_SPLIT.has(w) : w === '{' || w === '}' || isAlways(w, i)) flush();
        else seg.push(w);
      });
      flush();
      if (!cond) return;
      keyword = null;
    }
    if (name === 'export' || name === 'declare' || name === 'typeset' || name === 'readonly' || name === 'local') for (const w of a.slice(1)) if (ASSIGNMENT.test(w)) state.env.push(w);
    const scripts = Object.hasOwn(SCRIPT_RUNNERS, name) ? SCRIPT_RUNNERS[name](a) : null;
    if (scripts != null) {
      if ((name === 'su' || name === 'runuser') && loginShell(a)) moved();
      for (const s of scripts) nested(s);
      return;
    }
    const wrap = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name] : null;
    if (wrap) {
      const rest = wrap(a);
      if (!rest) return;
      if (changesFolder(name, a.slice(1, a.length - rest.length))) moved();
      for (const w of a.slice(0, Math.max(0, a.length - rest.length))) if (ASSIGNMENT.test(w)) env.push(w);
      a = rest;
      continue;
    }
    if (SHELLS.has(name)) {
      const inv = shellInvocation(a);
      if (inv.script !== undefined) {
        nested(inv.script);
        return;
      }
      if (inv.file === undefined) {
        // commands on stdin: a heredoc or here-string fed to the shell
        for (const body of cmd.heredocs) nested(body);
      }
      emit(a);
      return;
    }
    if (name === 'eval') {
      nested(a.slice(1).join(' '));
      return;
    }
    if (name === 'trap') {
      // trap [-lp] [--] [action] signal...: the action is a script the shell runs later (at EXIT,
      // or on a signal), read like eval's. -l and -p only print.
      reorderHit = true;
      let i = 1;
      while (i < a.length && /^-[lp]+$/.test(a[i])) i += 1;
      if (i > 1) return;
      if (a[i] === '--') i += 1;
      if (i < a.length && a[i] !== '-') nested(a[i]);
      return;
    }
    if (CHDIR.has(name)) moved();
    emit(a);
    if (name === 'find') {
      // find ... -exec rm -rf {} ; runs rm (-execdir in each file's folder)
      for (let i = 1; i < a.length; i++) {
        if (!/^-(?:exec|execdir|ok|okdir)$/.test(a[i])) continue;
        if (/dir$/.test(a[i])) moved();
        let j = i + 1;
        while (j < a.length && a[j] !== ';' && a[j] !== '+') j += 1;
        runs(a.slice(i + 1, j));
        i = j;
      }
    }
    const gr = gitRuns(a);
    // submodule foreach runs in each submodule, rebase -x and bisect run at the top of the work tree
    if (gr.length) moved();
    for (const r of gr) {
      if (r.script !== undefined) nested(r.script);
      else runs(r.argv);
    }
    return;
  }
  // more stacked wrappers than MAX_WRAPPERS: the rest isn't read
  limitHit = true;
}

let memo = { src: null, cmds: null };
// The variables the built-in bans read (hook managers, git config and the repo git uses from the environment)
const LINE_ENV = /^(?:HUSKY|HUSKY_SKIP_HOOKS|LEFTHOOK|SKIP|GIT_CONFIG\w*|GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR)\+?=/;

/**
 * The commands a command line runs, as argv arrays, with wrappers (sudo, env, xargs, nohup, timeout,
 * su -c, watch, VAR=value, ...) removed and `sh -c '...'`, `eval ...`, `find -exec`,
 * `git submodule foreach` and `git rebase -x` looked into. Each argv has `env`: the VAR=value
 * assignments in force for it, and `cwdMoved` when it runs after a `cd` (or in a folder a wrapper
 * chose), so its relative paths can't be read; in a line with a loop, a function or a trap, a `cd`
 * anywhere marks every command. The array has `tooComplex` set when the line went
 * past the nesting or wrapper limits, so part of it wasn't read.
 */
export function commandsIn(src) {
  if (memo.src === src) return memo.cmds;
  const out = [];
  const state = { env: [], movedAt: Infinity };
  limitHit = false;
  reorderHit = false;
  for (const c of lexCommands(src)) resolveInto(c, 0, out, state);
  // a loop, function or trap can run a command after a cd written later: the cd counts for all
  if (reorderHit && state.movedAt !== Infinity) state.movedAt = 0;
  // assignments made on their own (`export HUSKY=0; git commit`) apply to every command in the line.
  // Only the variables the bans read are passed on, in one array the commands share (marked
  // `shared`), so a line with many assignments and many commands isn't copied once per command.
  const shared = state.env.filter((e) => LINE_ENV.test(e));
  if (shared.length) {
    Object.defineProperty(shared, 'shared', { value: true });
    for (const a of out) a.env = a.env.length ? a.env.concat(shared) : shared;
  }
  // after a cd (or a wrapper that runs in another folder) the shell's folder isn't known
  for (let k = state.movedAt; k < out.length; k++) out[k].cwdMoved = true;
  out.tooComplex = limitHit;
  limitHit = false;
  reorderHit = false;
  memo = { src, cmds: out };
  return out;
}
