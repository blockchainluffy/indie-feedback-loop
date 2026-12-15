/* The parts of the implementation run that decide whether a fix is proven.
   They run in the app's checkout, as the WORKFLOW, never as the model: the
   model's own report of "tests pass" is not evidence.

   prove(): the change touches nothing protected, adds a regression test, that
   test FAILS on the code without the fix and PASSES with it, and the repo's
   checks and whole suite pass. The fix is taken out and put back with git
   (a patch of the non-test changes), so the test runs against exactly the
   code the change started from. The repo's commands run in a sandbox (sh). */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isProtected } from '../lib/repo-config.mjs';
import { jsonBlock } from '../lib/json-block.mjs';

const TAIL = 3000;
/* the environment commands run with: everything but the credentials, and
   not a test runner's own state (node --test inside node --test skips every
   file when NODE_TEST_CONTEXT is inherited) */
export function cleanEnv(env = process.env) {
  const out = { ...env };
  for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN', 'NODE_TEST_CONTEXT', 'E2E_SECRETS']) delete out[k];
  return out;
}
/* The repo's commands (its tests, checks and end-to-end tests) run code the
   model has just written, on the runner that later pushes the branch. So
   they run in a bubblewrap sandbox:
   - the whole system is read-only; only the checkout is writable, and /tmp
     is a new, empty folder;
   - .git stays read-only, so no hook or git setting can be planted for the
     workflow's own git commands that run later;
   - own process space: the runner's other processes (and their
     environments, which hold the tokens) are invisible, and every process
     the command starts is killed when it ends;
   - no network, except loopback (127.0.0.1), so tests can start local
     servers; the end-to-end tests get the network, which they need;
   - no sudo: bubblewrap sets no_new_privs, so setuid programs do not work.
   The app's setup commands (setup.mjs) run before the model has changed
   anything, so they run the repository's own code, need the internet and
   write caches in the home folder: they pass sandbox: false.
   IMPLEMENT_SANDBOX=off runs the commands directly; it is only for this
   repo's own tests on a machine without bubblewrap. */
export const sandboxOn = (env = process.env) => env.IMPLEMENT_SANDBOX !== 'off';
export function sandboxArgs(cwd, { network = false } = {}) {
  const root = path.resolve(cwd);
  return ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
    '--bind', root, root, '--ro-bind-try', path.join(root, '.git'), path.join(root, '.git'),
    '--unshare-all', ...(network ? ['--share-net'] : []), '--die-with-parent', '--new-session',
    '--chdir', root, '--', 'sh', '-c'];
}
/* The home folder is read-only in the sandbox, so npm gets its cache (and
   its logs) in the sandbox's /tmp. */
const SANDBOX_ENV = { npm_config_cache: '/tmp/.npm', npm_config_update_notifier: 'false' };
export const NO_NETWORK_NOTE = 'The tests and checks run in a sandbox without internet access (only 127.0.0.1 works). Tests must use local stand-ins for outside services; see "Tests must not use real external services" in docs/integration.md.';

export function sh(cmd, { cwd, timeoutMs = 15 * 60 * 1000, env = {}, network = false, sandbox: wanted = true } = {}) {
  const sandbox = wanted && sandboxOn();
  const [bin, args] = sandbox ? ['bwrap', [...sandboxArgs(cwd, { network }), cmd]] : ['sh', ['-c', cmd]];
  const r = spawnSync(bin, args, { cwd, env: { ...cleanEnv(), ...(sandbox ? SANDBOX_ENV : {}), ...env }, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  if (r.error && r.error.code === 'ENOENT') return { cmd, code: 'no sandbox', output: 'bubblewrap (bwrap) is not installed, so the command was not run' };
  const output = ((r.stdout || '') + (r.stderr || '')).slice(-TAIL);
  return { cmd, code: r.status === null ? (r.error ? 'timeout' : 'killed') : r.status, output };
}
/* The workflow's own git commands: without the credentials in their
   environment, and with hooks switched off. */
function git(args, cwd) {
  const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env: cleanEnv(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + (r.stderr || r.stdout).trim().slice(0, 300));
  return r.stdout;
}

/* the whole change against HEAD, new files included, as a diff */
export function fullDiff(cwd) {
  git(['add', '-A'], cwd);
  try { return git(['diff', '--cached', 'HEAD'], cwd); }
  finally { git(['reset', '-q'], cwd); }
}

/* what changed against HEAD, as [{ status: 'A'|'M'|'D', file }] (renames split) */
export function changes(cwd) {
  git(['add', '-A'], cwd);
  const out = git(['diff', '--cached', '--name-status', '--no-renames', 'HEAD'], cwd);
  git(['reset', '-q'], cwd);
  return out.split('\n').filter(Boolean).map(l => { const [status, ...rest] = l.split('\t'); return { status: status[0], file: rest.join('\t') }; });
}

/* A file whose name says it is a test: x.test.ts, x.spec.js, foo_test.go,
   test_foo.py, tests.py. */
const TEST_NAME = /(^|[._-])(test|spec)s?([._-]|$)|^test_/i;
/* A folder that holds tests and their helpers and fixtures. */
const TEST_DIR = /^(test|tests|__tests__|spec|specs)$/;
/* Whether a changed file is test code rather than part of the fix: its name
   says so, or it sits in a test folder. This covers a separate test folder
   (test/, tests/, spec/), tests next to the code (Vitest, Jest, Go, pytest)
   and __tests__ folders, without a setting. */
export const isTestPath = file => TEST_NAME.test(path.basename(file)) || file.split('/').slice(0, -1).some(d => TEST_DIR.test(d));
/* a regression test: a test file under tests.dir */
export const isTestFile = (file, dir) => file.startsWith(dir) && TEST_NAME.test(path.basename(file));
/* What a test file's path may contain. It goes into tests.one in single
   quotes (fillFile), so ( ) [ ] are harmless: Next.js page folders use them,
   e.g. app/(app)/dateien/[id]. Quotes, spaces, $ and the like are refused. */
const SAFE_PATH = /^[\w./@+()[\]-]+$/;

/* tests.one with {file} filled in: in single quotes, unless the command
   already quotes {file} itself ('{file}' or "{file}"). */
export function fillFile(template, file) {
  return template.replace(/(['"]?)\{file\}\1/g, (m, q) => (q ? q + file + q : `'${file}'`));
}

/* The agent cannot delete a file (it has no shell command for it), so a NEW
   file it emptied counts as deleted: removed here before anything is
   proven or committed. A new empty __init__.py, .gitkeep or .keep is kept,
   since those are empty on purpose. Returns the removed paths. */
const KEEP_EMPTY = new Set(['__init__.py', '.gitkeep', '.keep']);
export function dropEmptiedFiles(cwd) {
  const gone = [];
  for (const c of changes(cwd)) {
    if (c.status !== 'A' || KEEP_EMPTY.has(path.basename(c.file))) continue;
    const f = path.join(cwd, c.file);
    if (fs.lstatSync(f).isFile() && fs.statSync(f).size === 0) { fs.rmSync(f); gone.push(c.file); }
  }
  return gone;
}

export function prove(cwd, config) {
  const steps = [];
  const fail = (reason) => ({ ok: false, reason, steps });
  dropEmptiedFiles(cwd);
  const all = changes(cwd);
  if (!all.length) return fail('no change was made');
  const touched = all.filter(c => isProtected(c.file, config.protected)).map(c => c.file);
  if (touched.length) return fail('the change touches protected paths: ' + touched.join(', '));
  const testFiles = all.filter(c => c.status !== 'D' && isTestFile(c.file, config.tests.dir)).map(c => c.file);
  if (!testFiles.length) return fail(`no regression test was added under ${config.tests.dir}`);
  const bad = testFiles.find(f => !SAFE_PATH.test(f));
  if (bad) return fail('a test file name has characters the workflow will not put on a command line: ' + bad);
  /* the fix: every change that is not test code (not "everything outside
     tests.dir": in a repo with tests next to the code, tests.dir holds the
     code too) */
  const source = all.filter(c => !isTestPath(c.file));
  if (!source.length) return fail('only tests changed: there is no fix to prove');
  const runTests = () => testFiles.map(f => sh(fillFile(config.tests.one, f), { cwd }));

  /* red: the same tests on the code without the fix */
  const patch = path.join(cwd, '.implement', 'fix.patch');
  fs.mkdirSync(path.dirname(patch), { recursive: true });
  const files = source.map(c => c.file);
  git(['add', '-A', '--', ...files], cwd);
  fs.writeFileSync(patch, git(['diff', '--cached', '--binary', 'HEAD', '--', ...files], cwd));
  git(['reset', '-q', '--', ...files], cwd);
  const inHead = source.filter(c => c.status !== 'A').map(c => c.file);
  if (inHead.length) git(['checkout', '-q', 'HEAD', '--', ...inHead], cwd);
  for (const c of source.filter(c => c.status === 'A')) fs.rmSync(path.join(cwd, c.file), { force: true });
  let red;
  try { red = runTests(); }
  finally {
    git(['apply', '--binary', patch], cwd);
  }
  for (const r of red) steps.push({ step: 'without the fix (must fail)', ...r, pass: r.code !== 0 });
  if (red.every(r => r.code === 0)) return fail('the regression test passes WITHOUT the fix, so it does not reproduce the problem');

  /* green: with the fix, then the repo's own checks and its whole suite */
  for (const r of runTests()) steps.push({ step: 'with the fix (must pass)', ...r, pass: r.code === 0 });
  for (const c of config.checks) { const r = sh(c, { cwd }); steps.push({ step: 'check', ...r, pass: r.code === 0 }); }
  const suite = sh(config.tests.run, { cwd });
  steps.push({ step: 'whole suite', ...suite, pass: suite.code === 0 });
  const failed = steps.filter(s => !s.pass);
  if (failed.length) return fail('failed: ' + failed.map(s => `${s.step}: ${s.cmd}`).join('; '));
  return { ok: true, steps, testFiles, sourceFiles: files };
}

/* The end-to-end check: the repo's own scenario tests (e2e.run) against real
   services, with exactly the secrets e2e.secrets names, taken from the
   secrets the caller passes by name. They run in the sandbox too, but with
   the network. Output goes onto
   GitHub, so every secret value is blanked out of it. A missing secret is a
   failure, not a skipped check. Returns { ran, ok, required, steps, reason }. */
export function runE2E(cwd, config, allSecrets) {
  const e = config.e2e;
  if (!e) return { ran: false, ok: true, reason: 'no e2e in .indie-feedback-loop.yml' };
  const missing = e.secrets.filter(n => !allSecrets[n]);
  if (missing.length) return { ran: false, ok: false, required: e.required, steps: [], reason: 'these secrets are not set in the repository: ' + missing.join(', ') };
  const env = Object.fromEntries(e.secrets.map(n => [n, String(allSecrets[n])]));
  const blank = t => e.secrets.reduce((s, n) => (env[n].length >= 4 ? s.split(env[n]).join(`[secret:${n}]`) : s), t);
  const steps = [];
  for (const cmd of e.run) {
    const r = sh(cmd, { cwd, env, timeoutMs: 20 * 60 * 1000, network: true });
    steps.push({ step: 'end to end', cmd, code: r.code, output: blank(r.output), pass: r.code === 0 });
    if (r.code !== 0) break;
  }
  const ok = steps.every(s => s.pass);
  return { ran: true, ok, required: e.required, steps, reason: ok ? '' : 'failed: ' + steps.filter(s => !s.pass).map(s => s.cmd).join('; ') };
}

/* The independent check's answer: the LAST ```json block, and it counts as
   verified only when it says so, says the test reproduces the problem, every
   criterion it lists is met, and it names no file that is not part of the
   fix (a scratch file the agent left in the working tree would otherwise be
   committed with it). */
export function parseCheck(text) {
  const block = jsonBlock(text);
  if (block.error) return { verified: false, reasons: [/no ```json/.test(block.error) ? 'the check gave no json verdict' : 'the check verdict does not parse'] };
  const v = block.value || {};
  const criteria = Array.isArray(v.criteria) ? v.criteria.filter(c => c && typeof c.id === 'string').map(c => ({ id: c.id, met: c.met === true, why: String(c.why || '').slice(0, 500) })) : [];
  const reasons = Array.isArray(v.reasons) ? v.reasons.filter(r => typeof r === 'string').map(r => r.slice(0, 500)) : [];
  const unrelatedFiles = Array.isArray(v.unrelatedFiles) ? v.unrelatedFiles.filter(f => typeof f === 'string' && f.trim()).map(f => f.trim().slice(0, 300)).slice(0, 20) : [];
  const verified = v.verified === true && v.testReproducesProblem === true && criteria.length > 0 && criteria.every(c => c.met) && !unrelatedFiles.length;
  return { verified, testReproducesProblem: v.testReproducesProblem === true, criteria, unrelatedFiles, reasons };
}

/* The check before implementing: the LAST ```json block. It proceeds only on
   an explicit yes to all three questions; no answer is a no. */
export function parsePrecheck(text) {
  const block = jsonBlock(text);
  if (block.error) return { proceed: false, reasons: [/no ```json/.test(block.error) ? 'the check before implementing gave no json verdict' : 'the check before implementing does not parse'] };
  const v = block.value || {};
  const flags = { stillPresent: v.stillPresent === true, actionable: v.actionable === true, safe: v.safe === true };
  return {
    proceed: v.proceed === true && flags.stillPresent && flags.actionable && flags.safe, ...flags,
    reasons: Array.isArray(v.reasons) ? v.reasons.filter(r => typeof r === 'string').map(r => r.slice(0, 500)).slice(0, 12) : [],
    notes: typeof v.notes === 'string' ? v.notes.slice(0, 2000) : '',
  };
}

/* The agent's summary as the pull request's description: from its first
   "## " heading on. Anything before it is the agent talking to itself (a
   live run opened with a note about the sandbox's placeholder files). A
   summary without a heading is kept whole. */
export function prSummary(text) {
  const s = String(text || '');
  const m = /^## /m.exec(s);
  return (m ? s.slice(m.index) : s).trim();
}

/* the "## Acceptance criteria" ids of an issue body, for the check to answer */
export function criteriaIds(body) {
  const m = /^##\s+Acceptance criteria\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/mi.exec(String(body || ''));
  return [...new Set([...(m ? m[1] : '').matchAll(/\bAC(\d+)\b/g)].map(x => 'AC' + x[1]))];
}
