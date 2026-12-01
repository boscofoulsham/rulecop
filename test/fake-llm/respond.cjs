// Deterministic stand-in for an LLM, shared by the fake claude/codex CLIs and the HTTP mock.
// Rules are answered by keyword so tests can assert exact outcomes.
function respond(prompt) {
  if (prompt.includes('You turn rules')) {
    const rules = [];
    for (const m of prompt.matchAll(/^(\d+)\. (.*)$/gm)) {
      const index = Number(m[1]);
      const text = m[2];
      if (/early returns/i.test(text)) rules.push({ index, kind: 'judge', check_json: null, reason: 'Did the agent use early returns instead of nested if/else in the code it wrote?' });
      else if (/commit message/i.test(text)) rules.push({ index, kind: 'check', check_json: JSON.stringify({ type: 'commit_message', scope: 'subject', forbid: '^.{73,}' }), reason: 'subject length' });
      else if (/new dependency/i.test(text)) rules.push({ index, kind: 'check', check_json: '{"type":"forbid_pattern","pattern":"("}', reason: 'broken regex on purpose' });
      else if (/unsure/i.test(text)) rules.push({ index, kind: 'judge', check_json: null, reason: 'When the agent was unsure, did it ask instead of guessing?' });
      else rules.push({ index, kind: 'manual', check_json: null, reason: 'not visible in the session' });
    }
    return { rules };
  }
  if (prompt.includes('You check whether')) {
    const results = [];
    for (const m of prompt.matchAll(/^- id: (\S+)\n {2}question: (.*)$/gm)) {
      const [, id, q] = m;
      if (/early returns/i.test(q)) results.push({ id, verdict: 'fail', reason: 'added a nested if inside the route', quote: "import PDFDocument from 'pdfkit';" });
      else if (/unsure/i.test(q)) results.push({ id, verdict: 'fail', reason: 'guessed', quote: 'I guessed the currency format' });
      else results.push({ id, verdict: 'pass', reason: 'fine', quote: null });
    }
    return { results };
  }
  return {};
}
module.exports = { respond };
