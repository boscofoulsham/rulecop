import { homedir } from 'node:os';
import { summarize } from './checks.js';

const useColor = (stream) => stream && stream.isTTY && !process.env.NO_COLOR;
const paint = (on) => {
  const wrap = (code) => (s) => (on ? `\x1b[${code}m${s}\x1b[0m` : String(s));
  return { red: wrap('31'), green: wrap('32'), yellow: wrap('33'), dim: wrap('2'), bold: wrap('1') };
};

function tildify(p) {
  const h = homedir();
  return p && h && p.startsWith(h) ? `~${p.slice(h.length)}` : p;
}

function truncate(s, n) {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

const LABEL = { pass: 'PASS', partial: 'PARTIAL', fail: 'FAIL', warn: 'WARN', skip: 'SKIP', manual: 'MANUAL' };

// "only part of this rule is checked" line, for a rule whose check covers part of it
function partialNote(r) {
  return r.rule.notChecked ? `not checked: ${r.rule.notChecked}` : null;
}

export function textReport(results, meta, stream = process.stdout) {
  const c = paint(useColor(stream));
  const color = { pass: c.green, partial: c.yellow, fail: c.red, warn: c.yellow, skip: c.yellow, manual: c.dim };
  const lines = [];
  const session = meta.transcript ? `${meta.transcript.agent} session ${tildify(meta.transcript.path)}` : 'no agent session';
  lines.push(c.bold('rulecop check') + c.dim(`  diff: ${meta.diffLabel} (${meta.fileCount} file${meta.fileCount === 1 ? '' : 's'}); ${session}`));
  lines.push('');
  const checked = results.filter((r) => r.status !== 'manual');
  const order = { fail: 0, warn: 1, skip: 2, partial: 3, pass: 4 };
  checked.sort((a, b) => order[a.status] - order[b.status]);
  const idWidth = Math.min(32, Math.max(8, ...checked.map((r) => r.rule.id.length)));
  const labelWidth = Math.max(4, ...checked.map((r) => LABEL[r.status].length));
  for (const r of checked) {
    const head = `${color[r.status](LABEL[r.status].padEnd(labelWidth))}  ${r.rule.id.padEnd(idWidth)}  ${truncate(r.rule.text, 60)}${r.rule.proposedBy ? c.dim(' [llm]') : ''}`;
    lines.push(head + (r.rule.source ? c.dim(`  (${r.rule.source})`) : ''));
    for (const e of r.evidence.slice(0, 5)) lines.push(`      ${e.where}  ${c.dim(e.what)}`);
    if (r.evidence.length > 5) lines.push(c.dim(`      … ${r.evidence.length - 5} more`));
    if (partialNote(r)) lines.push(`      ${c.yellow(partialNote(r))}`);
    if (r.note && (!['pass', 'partial'].includes(r.status) || meta.verbose || /blocked/.test(r.note))) lines.push(c.dim(`      ${r.note}`));
  }
  const manual = results.filter((r) => r.status === 'manual');
  if (manual.length) {
    lines.push('');
    lines.push(c.dim(`Not checked automatically (${manual.length}), see .rulecop.yml:`));
    for (const r of manual.slice(0, meta.verbose ? manual.length : 8)) {
      lines.push(c.dim(`  ${truncate(r.rule.text, 70)}  (${r.rule.source || r.rule.id})`));
      if (meta.verbose) lines.push(c.dim(`      ${r.note}`));
    }
    if (!meta.verbose && manual.length > 8) lines.push(c.dim(`  … ${manual.length - 8} more (use --verbose)`));
  }
  const s = summarize(results);
  lines.push('');
  const tally = [
    s.fail ? c.red(`${s.fail} failed`) : `${s.fail} failed`,
    s.warn ? c.yellow(`${s.warn} warning${s.warn === 1 ? '' : 's'}`) : null,
    `${s.pass} passed`,
    s.partial ? c.yellow(`${s.partial} partly checked`) : null,
    s.skip ? c.yellow(`${s.skip} skipped`) : null,
    `${s.manual} manual`,
  ].filter(Boolean);
  lines.push(tally.join(', '));
  return lines.join('\n') + '\n';
}

function mdEscape(s) {
  return String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

function mdCode(s) {
  const t = String(s);
  return t.includes('`') ? `\`\` ${t} \`\`` : `\`${t}\``;
}

export function markdownReport(results, meta) {
  const s = summarize(results);
  const checked = results.filter((r) => r.status !== 'manual');
  const out = [];
  const headline = s.fail
    ? `### rulecop: ${s.fail} of ${checked.length} checked rule${checked.length === 1 ? '' : 's'} broken`
    : `### rulecop: all ${checked.length} checked rule${checked.length === 1 ? '' : 's'} followed${s.partial ? ` (${s.partial} only partly checked)` : ''}`;
  out.push(headline);
  out.push('');
  const session = meta.transcript ? `${meta.transcript.agent} session \`${meta.transcript.path.split(/[\\/]/).pop()}\`` : 'no agent session';
  out.push(`Checked ${meta.diffLabel} (${meta.fileCount} file${meta.fileCount === 1 ? '' : 's'}) and ${session} against the rules in ${meta.sources.join(', ') || '.rulecop.yml'}.`);
  out.push('');
  out.push('| | Rule | Source | Evidence |');
  out.push('|---|---|---|---|');
  const icon = { pass: '✅', partial: '🟡', fail: '❌', warn: '⚠️', skip: '⏭️' };
  const order = { fail: 0, warn: 1, skip: 2, partial: 3, pass: 4 };
  for (const r of [...checked].sort((a, b) => order[a.status] - order[b.status])) {
    let ev = r.evidence
      .slice(0, 3)
      .map((e) => `${mdCode(e.where)} ${mdEscape(e.what)}`)
      .join('<br>');
    if (r.evidence.length > 3) ev += `<br>… ${r.evidence.length - 3} more`;
    if (!ev && r.note) ev = mdEscape(r.note);
    if (partialNote(r)) ev = [ev, `**partly checked**, ${mdEscape(partialNote(r))}`].filter(Boolean).join('<br>');
    out.push(`| ${icon[r.status]} | ${mdEscape(r.rule.text)} | ${mdEscape(r.rule.source || '')} | ${ev} |`);
  }
  const manual = results.filter((r) => r.status === 'manual');
  if (manual.length) {
    out.push('');
    out.push(`<details><summary>${manual.length} rule${manual.length === 1 ? '' : 's'} need a human to check</summary>`);
    out.push('');
    for (const r of manual) out.push(`- ${mdEscape(r.rule.text)} (${mdEscape(r.rule.source || r.rule.id)}): ${mdEscape(r.note)}`);
    out.push('');
    out.push('</details>');
  }
  out.push('');
  out.push(`<sub>${s.fail} failed · ${s.warn} warnings · ${s.pass} passed · ${s.partial ? `${s.partial} partly checked · ` : ''}${s.skip} skipped · ${s.manual} manual · generated by rulecop</sub>`);
  return out.join('\n') + '\n';
}

export function jsonReport(results, meta) {
  return (
    JSON.stringify(
      {
        summary: summarize(results),
        diff: { label: meta.diffLabel, files: meta.fileCount },
        transcript: meta.transcript ? { path: meta.transcript.path, agent: meta.transcript.agent } : null,
        results: results.map((r) => ({
          id: r.rule.id,
          rule: r.rule.text,
          source: r.rule.source,
          type: r.rule.check ? r.rule.check.type : 'manual',
          status: r.status,
          not_checked: r.rule.notChecked || null,
          evidence: r.evidence,
          note: r.note,
        })),
      },
      null,
      2,
    ) + '\n'
  );
}
