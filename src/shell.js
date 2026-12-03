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

// ---- commands in a shell command line ------------------------------------------
//
// The built-in bans (force push, rm -rf, reset --hard, skipping hooks) look at the commands a
// command line runs, not at its text, so `git -C dir push -fu`, `rm -r -f` and `/bin/rm -Rf` are
// caught and `echo "git push --force"` is not. This is a lexer for the POSIX shell grammar
// (https://pubs.opengroup.org/onlinepubs/9799919799/utilities/V3_chap02.html), not a full shell:
// it splits a command line into simple commands at ; & | && || ( ) and newlines, removes quotes,
// escapes and line continuations, drops redirections and comments, and parses the commands inside
// $( ), backticks, <( ) and >( ). Heredoc bodies are data, unless they are fed to a shell.
// Not expanded: variables, aliases, functions, globs; scripts are not read.

const MAX_DEPTH = 24;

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
    if (depth >= MAX_DEPTH) return skipBalanced(src, from, close);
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
    if (c === '(') {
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
// reserved words that can come before a command (POSIX 2.4); `for x in ...` and `case` aren't commands anyway
const RESERVED = new Set(['!', '{', '}', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'time', '[[', 'coproc']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'fish']);

/** The command name without its directory: /usr/bin/git -> git, C:\\Git\\bin\\git.exe -> git. */
export function commandName(word) {
  return String(word).replace(/^.*[\\/]/, '').replace(/\.exe$/i, '');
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
};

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

function resolveInto(cmd, depth, out) {
  let a = cmd.argv;
  for (let guard = 0; guard < 32; guard++) {
    let k = 0;
    while (k < a.length && (ASSIGNMENT.test(a[k]) || RESERVED.has(a[k]))) k += 1;
    a = a.slice(k);
    if (!a.length) return;
    const name = commandName(a[0]);
    const wrap = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name] : null;
    if (wrap) {
      const rest = wrap(a);
      if (!rest) return;
      a = rest;
      continue;
    }
    if (SHELLS.has(name) && depth < MAX_DEPTH) {
      const inv = shellInvocation(a);
      if (inv.script !== undefined) {
        for (const c of lexCommands(inv.script, depth + 1)) resolveInto(c, depth + 1, out);
        return;
      }
      if (inv.file === undefined) {
        // commands on stdin: a heredoc or here-string fed to the shell
        for (const body of cmd.heredocs) for (const c of lexCommands(body, depth + 1)) resolveInto(c, depth + 1, out);
      }
      out.push(a);
      return;
    }
    if (name === 'eval' && depth < MAX_DEPTH) {
      for (const c of lexCommands(a.slice(1).join(' '), depth + 1)) resolveInto(c, depth + 1, out);
      return;
    }
    out.push(a);
    if (name === 'find') {
      // find ... -exec rm -rf {} ; runs rm
      for (let i = 1; i < a.length; i++) {
        if (!/^-(?:exec|execdir|ok|okdir)$/.test(a[i])) continue;
        let j = i + 1;
        while (j < a.length && a[j] !== ';' && a[j] !== '+') j += 1;
        resolveInto({ argv: a.slice(i + 1, j), heredocs: [] }, depth + 1, out);
        i = j;
      }
    }
    return;
  }
}

let memo = { src: null, cmds: null };

/**
 * The commands a command line runs, as argv arrays, with wrappers (sudo, env, xargs, nohup, timeout,
 * VAR=value, ...) removed and `sh -c '...'`, `eval ...` and `find -exec` looked into.
 */
export function commandsIn(src) {
  if (memo.src === src) return memo.cmds;
  const out = [];
  for (const c of lexCommands(src)) resolveInto(c, 0, out);
  memo = { src, cmds: out };
  return out;
}
