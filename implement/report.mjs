/* Workflow step: turn .implement/outcome.json into what goes to GitHub:
   title.txt + body.md for a proven change's pull request (a bug fix, or a
   feature request: the label feature or enhancement), comment.md for the
   issue otherwise, and the status as a step output. Model text is posted, so
   @mentions in it are defused. */
import fs from 'node:fs';
import path from 'node:path';
import { prSummary, NO_NETWORK_NOTE } from './core.mjs';

const OUT = '.implement';
const read = f => JSON.parse(fs.readFileSync(path.join(OUT, f), 'utf8'));
const issue = read('issue.json');
const outcome = fs.existsSync(path.join(OUT, 'outcome.json')) ? read('outcome.json') : { status: 'error', reason: 'the run produced no outcome', attempts: [] };
const quiet = t => String(t || '').replace(/(^|[^\w`])@(?=[\w-])/g, '$1@\u200b');
const run = process.env.RUN_URL ? `[run](${process.env.RUN_URL})` : 'the workflow run';
const tick = ok => (ok ? '✅' : '❌');

/* what the end-to-end check did, in one block (or a plain note that there is none) */
function e2eLines(e) {
  if (!e || !e.ran) return [`**End to end:** not checked${e && e.reason ? ` (${e.reason})` : ''}.`];
  return [`**End to end:** ${e.ok ? 'passed' : (e.required ? 'FAILED' : 'failed (not required)')}`, '',
    ...(e.steps.length ? [proofTable(e)] : []),
    ...e.steps.filter(s => !s.pass).map(s => '\n```\n' + s.output.slice(-1500) + '\n```')];
}

export function proofTable(proof) {
  return ['| Step | Command | Result |', '|---|---|---|',
    ...proof.steps.map(s => `| ${s.step} | \`${s.cmd.replace(/\|/g, '\\|')}\` | ${tick(s.pass)} exit ${s.code} |`)].join('\n');
}

if (outcome.status === 'proven') {
  const kind = issue.labels.some(l => /^(enhancement|feature)$/i.test(l.name)) ? 'feat' : 'fix';
  fs.writeFileSync(path.join(OUT, 'title.txt'), `${kind}: ${issue.title} (#${issue.number})`);
  const c = outcome.check;
  fs.writeFileSync(path.join(OUT, 'body.md'), [
    quiet(prSummary(outcome.summary)), '',
    '## Proof', '',
    `Regression test: ${outcome.proof.testFiles.map(f => '`' + f + '`').join(', ')}. It fails on the code without this change and passes with it; the repository's checks and whole suite pass.`, '',
    proofTable(outcome.proof), '',
    ...e2eLines(outcome.e2e), '',
    '### Independent check', '',
    `${tick(c.testReproducesProblem)} ${kind === 'feat' ? 'the test exercises the requested feature' : 'the test exercises the problem as reported'}`,
    ...c.criteria.map(x => `${tick(x.met)} **${x.id}**: ${quiet(x.why)}`),
    ...(c.reasons.length ? ['', ...c.reasons.map(r => '- ' + quiet(r))] : []), '',
    `Closes #${issue.number}`, '',
    '---', `Opened by the implementation agent (${run}, ${outcome.attempts.length} attempt(s)). Review before merging.`, '',
  ].join('\n'));
} else {
  const last = outcome.attempts[outcome.attempts.length - 1] || {};
  const pc = outcome.precheck || {};
  const lines = [
    outcome.status === 'declined' ? 'The implementation agent checked this issue before implementing it and stopped. Nothing was changed.' :
    outcome.status === 'nochange' ? 'The implementation agent made no change.' :
    outcome.status === 'error' ? 'The implementation agent did not finish.' :
    `The implementation agent could not prove the change after ${outcome.attempts.length} attempt(s), so nothing was committed.`,
    '', outcome.reason ? `**Why:** ${quiet(outcome.reason)}` : '',
  ];
  if (outcome.status === 'declined') {
    lines.push('', `${tick(pc.stillPresent)} the problem is still in the current code`, `${tick(pc.actionable)} the issue says clearly what to change and how to check it`,
               `${tick(pc.safe)} it is a safe, in-scope change for one pull request`, ...(pc.reasons || []).map(r => '- ' + quiet(r)),
               '', 'Edit the issue and add the label again to retry.');
  }
  if (last.proof && last.proof.steps && last.proof.steps.length) {
    lines.push('', proofTable(last.proof));
    /* a failed test may have needed the internet, which the sandbox does not give */
    if (last.proof.steps.some(s => !s.pass)) lines.push('', NO_NETWORK_NOTE);
  }
  if (outcome.e2e && outcome.e2e.ran !== undefined && (outcome.e2e.ran || !outcome.e2e.ok)) lines.push('', ...e2eLines(outcome.e2e));
  if (last.check && last.check.criteria) lines.push('', ...last.check.criteria.map(x => `${tick(x.met)} **${x.id}**: ${quiet(x.why)}`), ...(last.check.reasons || []).map(r => '- ' + quiet(r)));
  if (last.check && last.check.unrelatedFiles && last.check.unrelatedFiles.length) lines.push('', '- Files that are not part of the change: ' + last.check.unrelatedFiles.map(f => '`' + quiet(f) + '`').join(', '));
  if (outcome.summary) lines.push('', '<details><summary>What the agent said</summary>', '', quiet(outcome.summary), '', '</details>');
  lines.push('', `See the ${run}.`);
  fs.writeFileSync(path.join(OUT, 'comment.md'), lines.join('\n') + '\n');
}
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `status=${outcome.status}\n`);
console.log('status=' + outcome.status);
