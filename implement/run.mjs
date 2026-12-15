/* Workflow step: implement the issue and prove it, in the app's checkout.

   First a check before implementing (Claude Code, Sonnet, read-only): is the
   problem still in the current code, is the issue actionable, is it safe and
   in scope? Any no ends the run there (status declined), before anything is
   written. Then each attempt: Claude Code (Opus) writes the reproduction test and the fix, with
   file tools and only the repo's own check/test commands. Then the workflow
   proves it (core.mjs prove: red without the fix, green with it, checks and
   suite), and Claude Code (Sonnet) checks it independently against every
   acceptance criterion. A failed proof or check gets ONE more attempt, told
   what failed. The result is .implement/outcome.json:
     status: proven | unproven | declined | nochange | error
   and nothing is committed here (the workflow commits only "proven").

   Usage: node run.mjs   (cwd = the app's checkout, .implement/task.md written
   by .github/actions/implement;
   env CLAUDE_CODE_OAUTH_TOKEN, CLAUDE_BIN (default "claude")) */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { readRepoConfig, allowedBash } from '../lib/repo-config.mjs';
import { prove, parseCheck, parsePrecheck, criteriaIds, changes, fullDiff } from './core.mjs';

const HERE = import.meta.dirname;
const OUT = '.implement';
const config = readRepoConfig('.').config;
const issue = JSON.parse(fs.readFileSync(path.join(OUT, 'issue.json'), 'utf8'));
const fill = (file, vars) => Object.entries(vars).reduce((t, [k, v]) => t.replaceAll(`{{${k}}}`, v), fs.readFileSync(path.join(HERE, file), 'utf8'));
const MAX_ATTEMPTS = 2;
const TMP = path.resolve(OUT, 'tmp');
fs.mkdirSync(TMP, { recursive: true });

/* The model may not change .git: a hook or a git setting written there
   would run in the workflow's own git commands later (Claude Code's sandbox
   already keeps its shell commands out of .git/hooks and .git/config). */
const DENIED = ['Edit(.git/**)', 'Write(.git/**)'];

/* one headless Claude Code run; returns its JSON result (or an error result) */
function claude({ prompt, system, model, tools, allowed, maxTurns }) {
  const args = ['-p', prompt, '--model', model, '--max-turns', String(maxTurns), '--no-session-persistence',
    '--tools', tools.join(','), '--allowedTools', allowed.join(','), '--disallowedTools', DENIED.join(','),
    '--permission-mode', 'dontAsk', '--output-format', 'json',
    ...(system ? ['--append-system-prompt', system] : [])];
  const r = spawnSync(process.env.CLAUDE_BIN || 'claude', args, {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30 * 60 * 1000,
    /* the subscription token is for Claude Code itself: strip it from what its
       commands (the repo's tests) see, and never let a key outrank it */
    /* TMPDIR inside the checkout: the sandbox lets commands write there, and
       a test that makes a temp folder (the server kits do) then works */
    env: { ...process.env, ANTHROPIC_API_KEY: '', CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1', TMPDIR: TMP },
  });
  try { return JSON.parse(r.stdout); }
  catch { return { is_error: true, subtype: 'no_result', result: ((r.stderr || '') + (r.stdout || '')).slice(-1500) || 'Claude Code exited ' + r.status }; }
}

/* which tool calls Claude Code refused (a command outside the allow list, a
   write into .git), so a run log shows what the model tried */
const deniedCalls = r => (r.permission_denials || []).slice(0, 30).map(d => {
  const i = d.tool_input || {};
  return `${d.tool_name}: ${String(i.command || i.file_path || i.pattern || i.path || '').slice(0, 200)}`;
});

/* the run's rules, then the coding principles the change must follow */
const implementSystem = fill('rules.md', { PROTECTED: config.protected.map(p => '`' + p + '`').join(', ') })
  + '\n\n' + fs.readFileSync(path.join(HERE, 'principles.md'), 'utf8');
const allowed = ['Read', 'Edit', 'Write', 'Grep', 'Glob', ...allowedBash(config)];
const outcome = { status: 'unproven', attempts: [] };
let failure = '';

const docs = config.docs.map(d => '`' + d + '`').join(', ');
console.log('checking the issue before implementing');
const pre = claude({ prompt: fill('precheck-prompt.md', { DOCS: docs }), model: 'sonnet',
                     tools: ['Read', 'Grep', 'Glob'], allowed: ['Read', 'Grep', 'Glob'], maxTurns: 40 });
outcome.precheck = pre.is_error ? { proceed: false, reasons: ['the check did not finish: ' + String(pre.result || pre.subtype).slice(0, 500)] } : parsePrecheck(pre.result);
if (pre.is_error) Object.assign(outcome, { status: 'error', reason: 'the check before implementing did not finish' });
else if (!outcome.precheck.proceed) Object.assign(outcome, { status: 'declined', reason: 'the check before implementing found it should not be implemented as it stands' });

for (let attempt = 1; attempt <= MAX_ATTEMPTS && !['declined', 'error'].includes(outcome.status); attempt++) {
  const prompt = fill('prompt.md', {
    DOCS: docs,
    NOTES: outcome.precheck.notes ? `\nBefore you started, a reviewer checked the issue and noted:\n\n${outcome.precheck.notes}\n` : '',
    TEST_DIR: config.tests.dir, TEST_ONE: config.tests.one, TESTS_RUN: config.tests.run,
    EXAMPLE: config.tests.example ? ` (for example \`${config.tests.example}\`)` : '',
    CHECKS: config.checks.length ? config.checks.map(c => '`' + c + '`').join(', ') : 'none',
    RETRY: attempt > 1 ? `\n## This is attempt ${attempt}\n\nYour previous attempt is still in the working tree (a file you no longer want: empty it, and the workflow deletes it), and it was NOT accepted:\n\n${failure}\n\nFix that, keeping what was right.\n` : '',
  });
  console.log(`attempt ${attempt}: implementing`);
  const impl = claude({ prompt, system: implementSystem, model: 'opus', tools: ['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash'], allowed, maxTurns: 80 });
  const record = { attempt, implementer: { turns: impl.num_turns, subtype: impl.subtype, denied: (impl.permission_denials || []).length, deniedCalls: deniedCalls(impl) } };
  outcome.attempts.push(record);
  outcome.summary = impl.result || '';
  if (impl.is_error) {
    Object.assign(outcome, { status: 'error', reason: 'Claude Code did not finish: ' + String(impl.result || impl.subtype).slice(0, 800) });
    break;
  }
  if (!changes('.').length) {
    Object.assign(outcome, { status: 'nochange', reason: 'the agent changed nothing' });
    break;
  }

  console.log(`attempt ${attempt}: proving`);
  const proof = prove('.', config);
  record.proof = proof;
  if (!proof.ok) {
    failure = 'The workflow\'s proof failed: ' + proof.reason + '\n\n' +
      proof.steps.filter(s => !s.pass).map(s => `- ${s.step}: \`${s.cmd}\` exited ${s.code}\n\n\`\`\`\n${s.output.slice(-1500)}\n\`\`\``).join('\n');
    outcome.reason = proof.reason;
    continue;
  }

  console.log(`attempt ${attempt}: independent check`);
  fs.writeFileSync(path.join(OUT, 'fix.diff'), fullDiff('.'));
  fs.writeFileSync(path.join(OUT, 'proof.md'), proof.steps.map(s => `- ${s.step}: \`${s.cmd}\` exited ${s.code}`).join('\n') + '\n');
  const ids = criteriaIds(issue.body);
  const verify = claude({
    prompt: fill('verify-prompt.md', { CRITERIA: ids.join(', ') || '(none numbered)', TESTS: proof.testFiles.map(f => '`' + f + '`').join(', '), TEST_ONE: config.tests.one }),
    model: 'sonnet', tools: ['Read', 'Grep', 'Glob', 'Bash'], maxTurns: 40,
    allowed: ['Read', 'Grep', 'Glob', `Bash(${config.tests.one.replace('{file}', '*').replace(/\s*\*$/, ':*')})`],
  });
  const check = verify.is_error ? { verified: false, reasons: ['the independent check did not finish: ' + String(verify.result || verify.subtype).slice(0, 500)] } : parseCheck(verify.result);
  /* every criterion of the issue must have been answered */
  const missing = ids.filter(id => !check.criteria || !check.criteria.some(c => c.id === id));
  if (missing.length) { check.verified = false; check.reasons = [...(check.reasons || []), 'not answered: ' + missing.join(', ')]; }
  record.check = check;
  if (check.verified) { Object.assign(outcome, { status: 'proven', reason: '', proof, check }); break; }
  failure = 'The independent check did not accept it.\n\n' +
    (check.criteria || []).filter(c => !c.met).map(c => `- ${c.id} not met: ${c.why}`).join('\n') +
    (check.testReproducesProblem === false ? '\n- The test does not exercise the reported problem (or, for a feature request, the requested behaviour).' : '') +
    (check.unrelatedFiles && check.unrelatedFiles.length ? '\n- These files are not part of the change; delete them: ' + check.unrelatedFiles.map(f => '`' + f + '`').join(', ') : '') +
    '\n' + (check.reasons || []).map(r => '- ' + r).join('\n');
  outcome.reason = 'the independent check did not accept the fix';
  Object.assign(outcome, { proof, check });
}

fs.writeFileSync(path.join(OUT, 'outcome.json'), JSON.stringify(outcome, null, 2) + '\n');
console.log(`outcome: ${outcome.status}` + (outcome.reason ? ` (${outcome.reason})` : ''));
