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
