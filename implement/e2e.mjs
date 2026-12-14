/* Workflow step, after run.mjs: the end-to-end check, for a proven fix only.
   It runs in its own step so the secrets it needs (E2E_SECRETS, which the
   caller passes by name) are never in the environment of the model's run. A
   required check that fails turns "proven" into "unproven": no pull request.
   Writes .implement/e2e.json and updates .implement/outcome.json. */
import fs from 'node:fs';
import path from 'node:path';
import { readRepoConfig } from '../lib/repo-config.mjs';
import { runE2E } from './core.mjs';

const OUT = '.implement';
const outcomeFile = path.join(OUT, 'outcome.json');
const outcome = fs.existsSync(outcomeFile) ? JSON.parse(fs.readFileSync(outcomeFile, 'utf8')) : null;
const { config } = readRepoConfig('.');

let result;
if (!outcome || outcome.status !== 'proven') result = { ran: false, ok: true, reason: 'the fix was not proven, so the end-to-end check did not run' };
else {
  let secrets = {};
  try { secrets = JSON.parse(process.env.E2E_SECRETS || '{}') || {}; } catch { secrets = {}; }
  if (config.e2e) console.log(`end to end: ${config.e2e.run.join(' && ')} (secrets: ${config.e2e.secrets.join(', ') || 'none'})`);
  result = runE2E('.', config, secrets);
  for (const s of result.steps || []) console.log(`${s.pass ? 'ok  ' : 'FAIL'} ${s.cmd} (exit ${s.code})\n${s.pass ? '' : s.output}`);
  if (!result.ok && result.required) Object.assign(outcome, { status: 'unproven', reason: 'the end-to-end check failed: ' + result.reason });
}
outcome && (outcome.e2e = result);
fs.writeFileSync(path.join(OUT, 'e2e.json'), JSON.stringify(result, null, 2) + '\n');
if (outcome) fs.writeFileSync(outcomeFile, JSON.stringify(outcome, null, 2) + '\n');
console.log('end to end: ' + (result.ran ? (result.ok ? 'passed' : 'FAILED') : 'not run (' + result.reason + ')'));
