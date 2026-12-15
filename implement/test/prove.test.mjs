import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prove, parseCheck, criteriaIds, isTestFile, isTestPath, prSummary, sh, fullDiff, fillFile } from '../core.mjs';
import { parseRepoConfig } from '../../lib/repo-config.mjs';

/* The repo's commands run in bubblewrap (core.mjs sh). Where it cannot run
   (macOS, a container without user namespaces), these tests run the commands
   directly and skip the sandbox's own tests. */
const BWRAP = spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--unshare-all', 'true']).status === 0;
if (!BWRAP) process.env.IMPLEMENT_SANDBOX = 'off';
const sandboxTest = BWRAP ? test : test.skip;

const CONFIG = parseRepoConfig(`
checks: [node --check add.js]
tests: { run: "node --test 'test/*.test.mjs'", one: "node --test {file}", dir: test/ }
protected: [secret.txt]
`).config;

/* a repo whose add() is wrong: it subtracts */
function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prove-'));
  const w = (f, t) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), t); };
  w('add.js', 'export const add = (a, b) => a - b;\n');
  w('test/existing.test.mjs', "import { test } from 'node:test';\ntest('ok', () => {});\n");
  w('secret.txt', 'x\n');
  w('.git/info/exclude', '');
  execSync('git init -q && git add -A && git -c user.email=t@t -c user.name=t commit -qm init && printf ".implement/\\n" >> .git/info/exclude', { cwd: dir, shell: '/bin/sh' });
  return { dir, w, read: f => fs.readFileSync(path.join(dir, f), 'utf8') };
}
const REPRO = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../add.js';\ntest('adds', () => assert.equal(add(2, 3), 5));\n";

test('a real fix with a reproducing test is proven, and the fix is back in place afterwards', () => {
  const r = repo();
  r.w('test/add.test.mjs', REPRO);
  r.w('add.js', 'export const add = (a, b) => a + b;\n');
  const p = prove(r.dir, CONFIG);
  assert.equal(p.ok, true, p.reason + JSON.stringify(p.steps, null, 1));
  assert.deepEqual(p.testFiles, ['test/add.test.mjs']);
  assert.ok(p.steps.find(s => s.step.startsWith('without')).code !== 0, 'red');
  assert.equal(r.read('add.js'), 'export const add = (a, b) => a + b;\n', 'the fix is restored');
});

test('a test that passes without the fix does not prove anything', () => {
  const r = repo();
  r.w('test/add.test.mjs', "import { test } from 'node:test';\ntest('nothing', () => {});\n");
  r.w('add.js', 'export const add = (a, b) => a + b;\n');
  const p = prove(r.dir, CONFIG);
  assert.equal(p.ok, false);
  assert.match(p.reason, /passes WITHOUT the fix/);
  assert.equal(r.read('add.js'), 'export const add = (a, b) => a + b;\n', 'the fix is restored even then');
});

test('a fix that does not make the test pass, a protected change, no test or no fix are refused', () => {
  let r = repo();
  r.w('test/add.test.mjs', REPRO);
  r.w('add.js', 'export const add = (a, b) => a * b;\n');
  assert.match(prove(r.dir, CONFIG).reason, /with the fix/);
  r = repo(); r.w('test/add.test.mjs', REPRO); r.w('add.js', 'export const add = (a, b) => a + b;\n'); r.w('secret.txt', 'y\n');
  assert.match(prove(r.dir, CONFIG).reason, /protected paths: secret.txt/);
  r = repo(); r.w('add.js', 'export const add = (a, b) => a + b;\n');
  assert.match(prove(r.dir, CONFIG).reason, /no regression test/);
  r = repo(); r.w('test/add.test.mjs', REPRO);
  assert.match(prove(r.dir, CONFIG).reason, /only tests changed/);
  r = repo();
  assert.match(prove(r.dir, CONFIG).reason, /no change/);
});

test('a new source file is taken out for the red run and put back', () => {
  const r = repo();
  r.w('test/add.test.mjs', "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sum } from '../sum.js';\ntest('sum', () => assert.equal(sum([1, 2]), 3));\n");
  r.w('sum.js', 'export const sum = xs => xs.reduce((a, b) => a + b, 0);\n');
  const p = prove(r.dir, CONFIG);
  assert.equal(p.ok, true, p.reason);
  assert.ok(fs.existsSync(path.join(r.dir, 'sum.js')));
});

test('a test in a Next.js page folder, with ( ) and [ ] in its path, is proven', () => {
  const r = repo();
  r.w('test/(app)/[id]/add.test.mjs', REPRO.replace("'../add.js'", "'../../../add.js'"));
  r.w('add.js', 'export const add = (a, b) => a + b;\n');
  /* plain `node <file>` runs one test file as it is; `node --test <file>` would
     read [id] as a glob and find nothing (Vitest, as in the studio, takes the
     path as it is) */
  const p = prove(r.dir, { ...CONFIG, tests: { ...CONFIG.tests, one: 'node {file}' } });
  assert.equal(p.ok, true, p.reason + JSON.stringify(p.steps, null, 1));
  assert.deepEqual(p.testFiles, ['test/(app)/[id]/add.test.mjs']);
  assert.ok(p.steps.find(s => s.step.startsWith('without')).cmd.includes("'test/(app)/[id]/add.test.mjs'"), 'the path goes in quoted');
});

test('a test file name with a space, a quote or a $ is still refused', () => {
  for (const name of ['test/a b.test.mjs', "test/a'b.test.mjs", 'test/a$b.test.mjs']) {
    const r = repo();
    r.w(name, REPRO);
    r.w('add.js', 'export const add = (a, b) => a + b;\n');
    assert.match(prove(r.dir, CONFIG).reason, /characters the workflow will not put on a command line/, name);
  }
});

test('tests.one gets the path in single quotes, unless it quotes {file} itself', () => {
  assert.equal(fillFile('pnpm exec vitest run {file}', 'app/(app)/x.test.ts'), "pnpm exec vitest run 'app/(app)/x.test.ts'");
  assert.equal(fillFile("node --test '{file}'", 'test/a.test.mjs'), "node --test 'test/a.test.mjs'");
  assert.equal(fillFile('pytest "{file}" -q', 'tests/test_a.py'), 'pytest "tests/test_a.py" -q');
});

test('a new file the agent emptied counts as deleted, an empty __init__.py stays', () => {
  const r = repo();
  r.w('test/add.test.mjs', REPRO);
  r.w('add.js', 'export const add = (a, b) => a + b;\n');
  r.w('test/(app)/old.test.mjs', '');      /* a test it moved, emptied: its old place */
  r.w('probe.js', '');                     /* a helper it no longer wants */
  r.w('pkg/__init__.py', '');              /* empty on purpose */
  const p = prove(r.dir, CONFIG);
  assert.equal(p.ok, true, p.reason);
  assert.deepEqual(p.testFiles, ['test/add.test.mjs']);
  assert.equal(fs.existsSync(path.join(r.dir, 'test/(app)/old.test.mjs')), false);
  assert.equal(fs.existsSync(path.join(r.dir, 'probe.js')), false);
  assert.equal(fs.existsSync(path.join(r.dir, 'pkg/__init__.py')), true);
});

test('test or fix is told by the file, whatever the layout', () => {
  for (const f of ['test/add.test.mjs', 'test/helpers/server.mjs', 'tests/fixtures/data.json', 'tests/test_api.py',
    'app/test_foo.py', 'pkg/foo_test.go', 'src/__tests__/x.ts', 'spec/models/user_spec.rb',
    'app/src/app/(app)/dateien/dateien-sizes.test.ts', 'src/lib/x.spec.tsx']) assert.equal(isTestPath(f), true, f);
  for (const f of ['server.js', 'project/indie-app.jsx', 'src/lib/testing.ts', 'app/src/app/(app)/dateien/page.tsx',
    'pkg/foo.go', 'latest.json', 'contest/a.js']) assert.equal(isTestPath(f), false, f);
});

test('tests next to the code (tests.dir holds the code too): the code is the fix', () => {
  const r = repo();
  r.w('src/add.js', 'export const add = (a, b) => a - b;\n');
  execSync('git add -A && git -c user.email=t@t -c user.name=t commit -qm src', { cwd: r.dir, shell: '/bin/sh' });
  r.w('src/add.test.mjs', REPRO.replace("'../add.js'", "'./add.js'"));
  r.w('src/add.js', 'export const add = (a, b) => a + b;\n');
  const p = prove(r.dir, { ...CONFIG, tests: { ...CONFIG.tests, dir: 'src/' } });
  assert.equal(p.ok, true, p.reason + JSON.stringify(p.steps, null, 1));
  assert.deepEqual(p.testFiles, ['src/add.test.mjs']);
  assert.ok(p.steps.find(s => s.step.startsWith('without')).code !== 0, 'red without src/add.js changed');
});

test('a separate test folder (as in indie-chat): a changed test helper is not a fix', () => {
  const r = repo();
  r.w('test/add.test.mjs', REPRO);
  r.w('test/helpers/stand-in.mjs', 'export const x = 1;\n');
  assert.match(prove(r.dir, CONFIG).reason, /only tests changed/);
});

test('the independent check counts only a full yes', () => {
  const j = o => 'text\n```json\n' + JSON.stringify(o) + '\n```\n';
  assert.equal(parseCheck(j({ verified: true, testReproducesProblem: true, criteria: [{ id: 'AC1', met: true }] })).verified, true);
  assert.equal(parseCheck(j({ verified: true, testReproducesProblem: false, criteria: [{ id: 'AC1', met: true }] })).verified, false);
  assert.equal(parseCheck(j({ verified: true, testReproducesProblem: true, criteria: [{ id: 'AC1', met: false }] })).verified, false);
  assert.equal(parseCheck(j({ verified: true, testReproducesProblem: true, criteria: [] })).verified, false);
  assert.equal(parseCheck('no json').verified, false);
  /* a scratch file left in the working tree would be committed with the fix */
  const stray = parseCheck(j({ verified: true, testReproducesProblem: true, criteria: [{ id: 'AC1', met: true }], unrelatedFiles: ['.probe-tmp/probe.mjs'] }));
  assert.equal(stray.verified, false);
  assert.deepEqual(stray.unrelatedFiles, ['.probe-tmp/probe.mjs']);
  assert.deepEqual(parseCheck(j({ verified: true, testReproducesProblem: true, criteria: [{ id: 'AC1', met: true }], unrelatedFiles: [] })).unrelatedFiles, []);
  /* a note before the first heading is the agent talking to itself, not the description */
  assert.equal(prSummary('Those are placeholders the sandbox mounts.\n\n## What changed\nA fix.\n## Open points\nNone'), '## What changed\nA fix.\n## Open points\nNone');
  assert.equal(prSummary('No headings at all.'), 'No headings at all.');
  assert.equal(prSummary(''), '');
  assert.deepEqual(criteriaIds('## Acceptance criteria\n- AC1 a\n- AC2 b, see AC1\n## Scope\nAC9'), ['AC1', 'AC2']);
  assert.ok(isTestFile('test/issue-1.test.mjs', 'test/') && isTestFile('tests/test_api.py', 'tests/') && !isTestFile('test/helpers/server.mjs', 'test/'));
});

test('the check before implementing proceeds only on an explicit yes to everything', async () => {
  const { parsePrecheck } = await import('../core.mjs');
  const j = o => 'text\n```json\n' + JSON.stringify(o) + '\n```\n';
  const yes = { proceed: true, stillPresent: true, actionable: true, safe: true, reasons: ['r'], notes: 'n' };
  assert.equal(parsePrecheck(j(yes)).proceed, true);
  assert.equal(parsePrecheck(j(yes)).notes, 'n');
  assert.equal(parsePrecheck(j({ ...yes, stillPresent: false })).proceed, false, 'already fixed');
  assert.equal(parsePrecheck(j({ ...yes, safe: 'yes' })).proceed, false, 'only a real true counts');
  assert.equal(parsePrecheck(j({ ...yes, proceed: false })).proceed, false);
  assert.equal(parsePrecheck('no json').proceed, false);
});

test('the end-to-end check gets only its secrets, blanks them from output, and fails on a missing one', async () => {
  const { runE2E } = await import('../core.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-'));
  const config = parseRepoConfig(`
tests: { run: "true", one: "true {file}", dir: test/ }
e2e: { run: ["printf 'key=%s other=%s' \\"$E2E_KEY\\" \\"$OTHER_SECRET\\"; [ -n \\"$E2E_KEY\\" ]"], secrets: [E2E_KEY] }
`).config;
  const all = { E2E_KEY: 'sk-live-123456', OTHER_SECRET: 'must-not-appear', CLAUDE_CODE_OAUTH_TOKEN: 'x' };
  const r = runE2E(dir, config, all);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(r.steps[0].output, /key=\[secret:E2E_KEY\] other=$/, 'blanked, and an unlisted secret is not passed');
  assert.doesNotMatch(r.steps[0].output, /sk-live-123456/);
  const missing = runE2E(dir, config, {});
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /not set in the repository: E2E_KEY/);
  assert.deepEqual(runE2E(dir, parseRepoConfig('tests: { run: "true", one: "true {file}", dir: test/ }').config, all), { ran: false, ok: true, reason: 'no e2e in .indie-feedback-loop.yml' });
});

test('the workflow\'s git commands run no hook from the checkout', () => {
  const r = repo();
  r.w('.git/hooks/post-checkout', '#!/bin/sh\ntouch "$(git rev-parse --show-toplevel)/hook-ran"\n');
  fs.chmodSync(path.join(r.dir, '.git/hooks/post-checkout'), 0o755);
  r.w('test/add.test.mjs', REPRO);
  r.w('add.js', 'export const add = (a, b) => a + b;\n');
  assert.equal(prove(r.dir, CONFIG).ok, true);
  assert.match(fullDiff(r.dir), /a \+ b/);
  assert.equal(fs.existsSync(path.join(r.dir, 'hook-ran')), false, 'git checkout ran the post-checkout hook');
});

sandboxTest('sandbox: no network but loopback, and the end-to-end tests get the network', () => {
  const dir = repo().dir;
  const out = sh(`node -e "require('net').connect(53, '1.1.1.1').on('error', e => { console.log(e.code); process.exit(3) }).on('connect', () => process.exit(0))"`, { cwd: dir });
  assert.equal(out.code, 3, 'reached the internet: ' + out.output);
  const local = sh(`node -e "const s = require('net').createServer(c => c.end('hi')).listen(0, '127.0.0.1', () => require('net').connect(s.address().port, '127.0.0.1').on('data', d => { console.log(String(d)); process.exit(0) }))"`, { cwd: dir });
  assert.equal(local.code, 0, local.output);
  assert.match(local.output, /hi/);
  /* with network: the sandbox shares the runner's network (the loopback check
     works either way; the internet may be blocked by the machine itself) */
  assert.equal(sh('true', { cwd: dir, network: true }).code, 0);
});

sandboxTest('sandbox: only the checkout and a private /tmp are writable; .git and home are not', () => {
  const r = repo();
  const home = os.homedir();
  const res = sh(`echo x > inside.txt && echo x > /tmp/scratch.txt && cat /tmp/scratch.txt >/dev/null && ! (echo x > .git/hooks/pre-commit) 2>/dev/null && ! (echo x >> .git/config) 2>/dev/null && ! (echo x > "${home}/sandbox-probe") 2>/dev/null && echo ok`, { cwd: r.dir });
  assert.equal(res.code, 0, res.output);
  assert.match(res.output, /ok/);
  assert.ok(fs.existsSync(path.join(r.dir, 'inside.txt')));
  assert.equal(fs.existsSync('/tmp/scratch.txt'), false, "the sandbox's /tmp is its own");
  assert.equal(fs.existsSync(path.join(r.dir, '.git/hooks/pre-commit')), false);
  assert.equal(fs.existsSync(path.join(home, 'sandbox-probe')), false);
});

sandboxTest('sandbox: no credentials, no view of other processes, no privileges, nothing left running', async () => {
  const dir = repo().dir;
  /* another process on the runner whose environment holds a token */
  const other = spawn('sleep', ['30'], { env: { ...process.env, PUSH_TOKEN: 'tok-visible-only-outside' }, stdio: 'ignore' });
  try {
    /* control: outside the sandbox the token is readable (once sleep has started) */
    let seen = '';
    for (let i = 0; i < 40 && !/environ/.test(seen); i++) {
      await new Promise(res => setTimeout(res, 50));
      seen = spawnSync('sh', ['-c', 'grep -l tok-visible-only-outside /proc/[0-9]*/environ 2>/dev/null'], { encoding: 'utf8' }).stdout;
    }
    assert.match(seen, /environ/, 'control: outside the sandbox the token is readable');
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'oauth-must-not-reach-tests';
    const res = sh('env; grep -l tok-visible-only-outside /proc/[0-9]*/environ 2>/dev/null; grep NoNewPrivs /proc/self/status', { cwd: dir });
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    assert.doesNotMatch(res.output, /oauth-must-not-reach-tests/);
    assert.doesNotMatch(res.output, /environ/, 'the sandbox sees another process: ' + res.output);
    assert.match(res.output, /NoNewPrivs:\s*1/, 'sudo and other setuid programs must not work');
  } finally { other.kill(); }
  /* a background process the tests start does not outlive them */
  const bg = sh('(setsid sleep 6123 &) ; echo started', { cwd: dir });
  assert.match(bg.output, /started/);
  const running = () => fs.readdirSync('/proc').filter(p => /^\d+$/.test(p)).some(p => {
    try { return fs.readFileSync(`/proc/${p}/cmdline`, 'utf8') === 'sleep\u00006123\u0000'; } catch { return false; }
  });
  /* the kernel ends the sandbox's processes right after it exits; allow it a moment */
  for (let i = 0; i < 20 && running(); i++) await new Promise(res => setTimeout(res, 50));
  assert.equal(running(), false, 'a process started in the sandbox is still running');
});
