import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateReport, lastTurn, parseVerdict, renderIssue, quietMentions, evidencePath, settle, issueProblems, checkIssue, filing, postIssue } from '../report.js';
import { buildPrompt, RUBRIC } from '../prompt.js';
import { baseUrlOf } from '../judge.js';

const PNG = 'data:image/png;base64,' + Buffer.from('fake png').toString('base64');
const good = () => ({
  version: 1, app: 'indie-chat', id: 'fb_0123456789abcdef', sentAt: '2026-11-17T14:00:00.000Z',
  deployment: 'indie.chat', commit: 'c791a21',
  sender: { email: 'koch@brainbot.com', role: 'member' },
  report: { what: 'The files panel does not refresh', expected: 'The new file shows' },
  images: [PNG],
  context: { view: 'agent', agentName: 'Writer', lang: 'en', extra: 'dropped' },
});

test('a good report is accepted, images decoded, unknown context dropped', () => {
  const { report, images, error } = validateReport(good());
  assert.equal(error, undefined);
  assert.equal(report.imageCount, 1);
  assert.deepEqual(images[0], { ext: 'png', bytes: Buffer.from('fake png') });
  assert.equal(report.context.agentName, 'Writer');
  assert.equal('extra' in report.context, false);
  assert.equal('images' in report, false);
});

test('reports that would be unsafe or useless are refused', () => {
  const bad = (patch, why) => {
    const r = { ...good(), ...patch };
    assert.ok(validateReport(r).error, why);
  };
  bad({ id: '../../etc' }, 'id is a folder name');
  bad({ version: 2 }, 'unknown version');
  bad({ app: undefined }, 'no app');
  bad({ app: '../indie-chat' }, 'app is a registry id');
  bad({ commit: 'main; rm -rf /' }, 'commit is passed to git');
  bad({ report: { what: '   ' } }, 'empty report');
  bad({ report: { what: 'x'.repeat(5001) } }, 'too long');
  bad({ images: [PNG, PNG, PNG, PNG] }, 'too many images');
  bad({ images: ['data:image/svg+xml;base64,PHN2Zz4='] }, 'svg is not an image we take');
  bad({ sender: { role: 'member' } }, 'no email');
  assert.equal(validateReport(null).error, 'not an object');
});

test('the answer is the last turn_end, with its stop reason', () => {
  const jsonl = [
    '{"type":"turn_end","message":{"content":[{"type":"text","text":"looking"}],"stopReason":"toolUse"}}',
    'not json',
    '{"type":"message_update"}',
    '{"type":"turn_end","message":{"content":[{"type":"thinking","thinking":"hmm"},{"type":"text","text":"done "},{"type":"text","text":"now"}],"stopReason":"stop"}}',
  ].join('\n');
  assert.deepEqual(lastTurn(jsonl), { text: 'done now', stopReason: 'stop', error: null });
  assert.equal(lastTurn('{"type":"agent_start"}'), null);
});

const fence = o => 'Some reasoning.\n\n```json\n' + JSON.stringify(o) + '\n```\n';
test('a verdict is read from the LAST json block and checked', () => {
  const v = parseVerdict('```json\n{"verdict":"invalid"}\n```\n' + fence({
    verdict: 'valid', confidence: 1.7, summary: 's', reasons: ['r', 3],
    evidence: [{ file: '/repo/server.js', line: 10, note: 'n' }, { line: 3 }],
    issue: { title: '  Files panel stale  ', body: '## Problem\nx' },
  }));
  assert.equal(v.error, undefined);
  assert.equal(v.verdict.verdict, 'valid');
  assert.equal(v.verdict.confidence, 1);
  assert.deepEqual(v.verdict.reasons, ['r']);
  assert.equal(v.verdict.evidence.length, 1);
  assert.equal(v.verdict.issue.title, 'Files panel stale');
});

test('verdicts missing what they need are errors, not guesses', () => {
  assert.match(parseVerdict('no block here').error, /no ```json block/);
  assert.match(parseVerdict('```json\n{nope\n```').error, /does not parse/);
  assert.match(parseVerdict(fence({ verdict: 'maybe' })).error, /unknown verdict/);
  assert.match(parseVerdict(fence({ verdict: 'valid' })).error, /issue.title/);
  assert.match(parseVerdict(fence({ verdict: 'duplicate' })).error, /duplicateOf/);
  assert.equal(parseVerdict(fence({ verdict: 'duplicate', duplicateOf: 12 })).verdict.duplicateOf, 12);
  assert.equal(parseVerdict(fence({ verdict: 'unclear', reasons: ['which agent?'] })).verdict.verdict, 'unclear');
});

test('the issue links evidence at the judged commits and names the sender only in the footer', () => {
  const { verdict } = parseVerdict(fence({
    verdict: 'valid', confidence: 0.8, summary: 's',
    evidence: [{ file: '/repo/project/indie-app.jsx', line: 42, note: 'ask @maintainer' }, { file: '/main/server.js', note: 'still there' }],
    issue: { title: 'T', body: '## Problem\nping @everyone' },
  }));
  const { report } = validateReport(good());
  const body = renderIssue({ verdict, report, repos: { repo: 'brainbot-com/indie-chat', main: 'brainbot-com/indie-chat' }, shas: { repo: 'a'.repeat(40), main: 'b'.repeat(40) }, judgedAt: '2026-11-17T15:00:00Z' });
  assert.match(body, /\(https:\/\/github\.com\/brainbot-com\/indie-chat\/blob\/a{40}\/project\/indie-app\.jsx#L42\)/);
  assert.match(body, /blob\/b{40}\/server\.js\) \(main\)/);
  assert.match(body, /Reported by: koch@brainbot\.com \(member\)/);
  assert.match(body, /App: `indie-chat`/);
  assert.doesNotMatch(body, /ping @everyone/);
  assert.doesNotMatch(body, /ask @maintainer/);
  assert.match(body, /1 screenshot\(s\) kept on the judge/);
});

test('mentions are defused, emails and code are left alone', () => {
  assert.equal(quietMentions('hi @bob'), 'hi @​bob');
  assert.equal(quietMentions('@bob first'), '@​bob first');
  assert.equal(quietMentions('mail a@b.com'), 'mail a@b.com');
  assert.equal(quietMentions('`@scope/pkg`'), '`@scope/pkg`');
});

test('evidence paths name their tree', () => {
  assert.deepEqual(evidencePath('/repo/a/b.js'), { tree: 'repo', path: 'a/b.js' });
  assert.deepEqual(evidencePath('main/x.js'), { tree: 'main', path: 'x.js' });
  assert.deepEqual(evidencePath('server.js'), { tree: 'repo', path: 'server.js' });
});

test('the prompt never carries the sender', () => {
  const { report } = validateReport(good());
  const app = { id: 'indie-chat', repo: 'brainbot-com/indie-chat' };
  const p = buildPrompt({ report, app, commitKnown: true, knownIssues: [{ number: 7, title: 'Old', excerpt: 'a\n b' }], imageNames: ['1.png'] });
  assert.doesNotMatch(p, /koch@brainbot\.com/);
  assert.doesNotMatch(p, /member/);
  assert.match(p, /#7: Old\n  a b/);
  assert.match(p, /\/in\/1\.png/);
  assert.match(p, /c791a21 \(checked out at \/repo\)/);
  assert.match(buildPrompt({ report: { ...report, commit: 'dev' }, app, commitKnown: false, knownIssues: [] }), /unknown \("dev"\)/);
});

test('the model URL may be given as base or full endpoint', () => {
  assert.equal(baseUrlOf('https://x.ai/v1/chat/completions'), 'https://x.ai/v1');
  assert.equal(baseUrlOf('https://x.ai/v1/'), 'https://x.ai/v1');
});

test('a valid verdict is filed only when confident and confirmed', () => {
  const valid = c => ({ verdict: 'valid', confidence: c, summary: 's', issue: { title: 'T', body: 'b' } });
  assert.equal(settle(valid(0.9), valid(0.8), 0.7).verdict, 'valid');
  assert.equal(settle(valid(0.9), null, 0.7).verdict, 'valid', 'no second run asked for');
  const low = settle(valid(0.55), null, 0.7);
  assert.equal(low.verdict, 'unclear');
  assert.match(low.reason, /0\.55, below 0\.7/);
  assert.equal(low.unconfirmed, 'valid');
  assert.equal(low.issue.title, 'T', 'the write-up is kept');
  assert.match(settle(valid(0.9), { verdict: 'invalid', summary: 'works as designed' }, 0.7).reason, /second judgement said invalid: works as designed/);
  assert.match(settle(valid(0.9), valid(0.6), 0.7).reason, /second judgement was valid at confidence 0\.6/);
  assert.equal(settle(valid(0.75), valid(0.6), 0.7, 0.5).verdict, 'valid', 'agreement at the lower bar is enough');
  assert.match(settle(valid(0.75), valid(0.4), 0.7, 0.5).reason, /0\.4, below 0\.5/);
  assert.equal(settle(valid(0.6), valid(0.9), 0.7, 0.5).verdict, 'unclear', 'the first run still needs 0.7');
  assert.match(settle(valid(0.9), { verdict: 'error', reason: 'timed out' }, 0.7).reason, /said error: timed out/);
  const inv = { verdict: 'invalid', confidence: 0.2 };
  assert.equal(settle(inv, null, 0.7), inv, 'other verdicts pass through');
});

const ISSUE = ['## Problem', 'p', '## Steps to reproduce', '1. x', '## Expected / Actual', 'e', '## Cause', 'server.js:10',
  '## Acceptance criteria', '- AC1: the key is sent', '- AC2: no key, no header',
  '## Reproduction test', 'In test/: boot the server with a stand-in model that answers 401 without a Bearer header; POST /api/chat; assert 200.',
  '## Scope', 'server.js'].join('\n');
test('a valid issue must have every section, numbered criteria and a reproduction test', () => {
  assert.equal(issueProblems(ISSUE), null);
  assert.match(issueProblems(ISSUE.replace('## Scope', '## Notes')), /lacks "## Scope"/);
  assert.match(issueProblems(ISSUE.replace(/AC\d/g, 'x')), /not numbered/);
  assert.match(issueProblems(ISSUE.replace('- AC2', '- AC2\n- AC3\n- AC4\n- AC5\n- AC6')), /more than 5/);
  assert.match(issueProblems(ISSUE.replace(/In test\/.*\n/, 'x\n')), /reproduction test section/);
  assert.match(issueProblems(ISSUE.replace('server.js:10', '```js\nfix()\n```')), /code in Cause/);
  const valid = { verdict: 'valid', confidence: 0.9, issue: { title: 'T', body: ISSUE.replace('## Scope', '## X') } };
  const out = checkIssue(valid);
  assert.equal(out.verdict, 'unclear');
  assert.equal(out.unconfirmed, 'valid');
  assert.equal(checkIssue({ ...valid, issue: { title: 'T', body: ISSUE } }).verdict, 'valid');
});

test('evidence in the upstream tree links to the upstream repo', () => {
  const { verdict } = parseVerdict(fence({ verdict: 'valid', fileIn: 'upstream', evidence: [{ file: '/upstream/server.js', line: 3 }], issue: { title: 'T', body: ISSUE } }));
  assert.equal(verdict.fileIn, 'upstream');
  const { report } = validateReport({ ...good(), app: 'crefo-chat' });
  const body = renderIssue({ verdict, report, repos: { repo: 'o/crefo-chat', main: 'o/crefo-chat', upstream: 'o/indie-chat' },
                              shas: { repo: 'a'.repeat(40), main: 'a'.repeat(40), upstream: 'c'.repeat(40) }, judgedAt: 'now' });
  assert.match(body, /https:\/\/github\.com\/o\/indie-chat\/blob\/c{40}\/server\.js#L3/);
  assert.match(body, /filed in o\/indie-chat \(the app is built on it\)/);
});

/* a screen recording: the bytes must be the kind of file the type says */
const MP4_BYTES = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(16)]);
const WEBM_BYTES = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(16)]);
const dataUrl = (type, bytes) => `data:video/${type};base64,` + bytes.toString('base64');

test('a screen recording is accepted and stored by its type', () => {
  const mov = validateReport({ ...good(), video: dataUrl('quicktime', MP4_BYTES) });
  assert.equal(mov.error, undefined);
  assert.deepEqual(mov.video, { ext: 'mov', bytes: MP4_BYTES });
  assert.deepEqual(mov.report.video, { ext: 'mov', bytes: MP4_BYTES.length });
  assert.equal('video' in mov.report && typeof mov.report.video.bytes, 'number', 'report.json keeps the size, not the bytes');
  assert.equal(validateReport({ ...good(), video: dataUrl('mp4', MP4_BYTES) }).video.ext, 'mp4');
  assert.equal(validateReport({ ...good(), video: dataUrl('webm', WEBM_BYTES) }).video.ext, 'webm');
  const none = validateReport(good());
  assert.equal(none.video, null);
  assert.equal(none.report.video, null);
});

test('a recording of the wrong kind, a disguised file or one too large is refused', () => {
  const bad = (video, why) => assert.ok(validateReport({ ...good(), video }).error, why);
  bad('data:video/avi;base64,AAAA', 'not a type we take');
  bad(dataUrl('mp4', WEBM_BYTES), 'WebM bytes sent as MP4');
  bad(dataUrl('webm', MP4_BYTES), 'MP4 bytes sent as WebM');
  bad(dataUrl('mp4', Buffer.from('#!/bin/sh\necho hi\n')), 'a script sent as MP4');
  bad(42, 'not a string');
  bad(dataUrl('mp4', Buffer.concat([MP4_BYTES, Buffer.alloc(25 * 1024 * 1024)])), 'over 25 MB');
});

test('the prompt lists the frames of a recording in time order, or says it could not be read', () => {
  const { report } = validateReport(good());
  const app = { id: 'indie-chat', repo: 'brainbot-com/indie-chat' };
  const p = buildPrompt({ report, app, commitKnown: true, knownIssues: [], frameNames: ['0000.0s.jpg', '0008.0s.jpg', '0125.6s.jpg'] });
  assert.match(p, /## Screen recording\n\n3 frames/);
  assert.match(p, /\/video\/0008\.0s\.jpg \(at 0:08\)\n- \/video\/0125\.6s\.jpg \(at 2:05\)/);
  assert.match(buildPrompt({ report, app, commitKnown: true, knownIssues: [], videoUnreadable: true }), /could not be read/);
  assert.match(buildPrompt({ report, app, commitKnown: true, knownIssues: [] }), /## Screen recording\n\n\(none\)/);
});

test('the issue says whether a screen recording was reviewed', () => {
  const { report } = validateReport(good());
  const verdict = { verdict: 'valid', confidence: 0.9, evidence: [], issue: { title: 'T', body: '## Problem\nx' } };
  const args = { verdict, report, repos: { repo: 'o/a', main: 'o/a' }, shas: { repo: 'a'.repeat(40), main: 'a'.repeat(40) }, judgedAt: 'now' };
  assert.doesNotMatch(renderIssue(args), /screen recording/);
  assert.match(renderIssue({ ...args, videoFrames: 12 }), /A screen recording kept on the judge with the report \(12 frame\(s\) shown to the judging model\)/);
  assert.match(renderIssue({ ...args, videoFrames: 0 }), /could not be read, so it was not reviewed/);
});

/* The judge decides the type of a report from its text: bug, feature or
   feedback. Each type allows only some verdicts, has its own issue format,
   and feedback is filed in the shared feedback repository. */
test('a verdict carries its type, a missing type is a bug, and a verdict must fit its type', () => {
  assert.equal(parseVerdict(fence({ verdict: 'invalid' })).verdict.type, 'bug', 'answers without a type are bugs');
  assert.equal(parseVerdict(fence({ type: 'feature', verdict: 'exists' })).verdict.type, 'feature');
  assert.equal(parseVerdict(fence({ type: 'feedback', verdict: 'invalid' })).verdict.verdict, 'invalid');
  assert.match(parseVerdict(fence({ type: 'praise', verdict: 'valid' })).error, /unknown type "praise"/);
  assert.match(parseVerdict(fence({ type: 'feature', verdict: 'fixed_on_main' })).error, /does not apply to a feature/);
  assert.match(parseVerdict(fence({ type: 'bug', verdict: 'exists' })).error, /does not apply to a bug/);
  assert.match(parseVerdict(fence({ type: 'feedback', verdict: 'unclear' })).error, /does not apply to a feedback/);
  const fb = parseVerdict(fence({ type: 'feedback', verdict: 'valid', fileIn: 'upstream', issue: { title: 'T', body: 'b' } })).verdict;
  assert.equal(fb.fileIn, 'app', 'feedback is never filed in the platform an app is built on');
});

const FEATURE = ['## Need', 'Owners want to export a chat.', '## Current behaviour', 'No export: project/indie-app.jsx:120',
  '## Proposal', 'An Export button in the chat menu that downloads Markdown.', '## Acceptance criteria', '- AC1: GET /api/chats/:id/export returns Markdown',
  '## Scope', 'server.js, project/indie-app.jsx'].join('\n');
const FEEDBACK = ['## Summary', 'Likes the new sidebar.', '## What they said', '> The new sidebar is much easier to use', '## Where they were', 'Chat view'].join('\n');
test('feature and feedback issues have their own sections, and only bugs need a reproduction test', () => {
  assert.equal(issueProblems(FEATURE, 'feature'), null);
  assert.match(issueProblems(FEATURE.replace('## Proposal', '## Idea'), 'feature'), /lacks "## Proposal"/);
  assert.match(issueProblems(FEATURE.replace('AC1', 'one'), 'feature'), /not numbered/);
  assert.match(issueProblems(FEATURE.replace('An Export button', '```js\nexport()\n```'), 'feature'), /code in Proposal/);
  assert.equal(issueProblems(FEEDBACK, 'feedback'), null);
  assert.match(issueProblems(FEEDBACK.replace('## Summary', '## Gist'), 'feedback'), /lacks "## Summary"/);
  assert.match(issueProblems(FEATURE, 'bug'), /lacks "## Problem"/, 'a bug still needs the bug sections');
  assert.equal(checkIssue({ type: 'feedback', verdict: 'valid', issue: { title: 'T', body: FEEDBACK } }).verdict, 'valid');
  assert.equal(checkIssue({ type: 'feature', verdict: 'valid', issue: { title: 'T', body: FEEDBACK } }).verdict, 'unclear');
});

test('bugs and features are filed in the app repository, feedback in the feedback repository with the app in the title', () => {
  const v = (type, extra = {}) => ({ type, verdict: 'valid', fileIn: 'app', issue: { title: 'The new sidebar is much easier to use' }, ...extra });
  const where = (verdict, more = {}) => filing({ verdict, appRepo: 'brainbot-com/indie-chat', feedbackRepo: 'brainbot-com/indie-apps-feedback', ...more });
  assert.deepEqual(where(v('bug')), { repo: 'brainbot-com/indie-chat', title: 'The new sidebar is much easier to use', labels: ['validated-feedback', 'bug'] });
  assert.deepEqual(where(v('feature')).labels, ['validated-feedback', 'feature']);
  assert.equal(where(v('bug', { fileIn: 'upstream' }), { upstreamRepo: 'brainbot-com/indie-chat' }).repo, 'brainbot-com/indie-chat');
  const fb = where(v('feedback'));
  assert.equal(fb.repo, 'brainbot-com/indie-apps-feedback');
  assert.equal(fb.title, '[indie-chat] The new sidebar is much easier to use');
  assert.deepEqual(fb.labels, ['validated-feedback', 'feedback']);
  assert.equal(where(v('feedback', { issue: { title: '[indie-chat] Nice' } })).title, '[indie-chat] Nice', 'no second prefix');
  assert.equal(filing({ verdict: v('feedback'), appRepo: 'brainbot-com/indie-chat' }).repo, null, 'without a feedback repository it is not filed');
});

test('a feedback issue has no evidence section, and every issue links the app repository', () => {
  const { report } = validateReport(good());
  const args = { report, repos: { repo: 'brainbot-com/indie-chat', main: 'brainbot-com/indie-chat' }, shas: { repo: 'a'.repeat(40), main: 'a'.repeat(40) }, judgedAt: 'now' };
  const feedback = renderIssue({ ...args, verdict: { type: 'feedback', verdict: 'valid', evidence: [], issue: { title: 'T', body: FEEDBACK } } });
  assert.doesNotMatch(feedback, /## Evidence/);
  assert.match(feedback, /App: `indie-chat` \(\[brainbot-com\/indie-chat\]\(https:\/\/github\.com\/brainbot-com\/indie-chat\)\)/);
  assert.match(feedback, /Reported by: koch@brainbot\.com \(member\)/);
  const bug = renderIssue({ ...args, verdict: { type: 'bug', verdict: 'valid', evidence: [], issue: { title: 'T', body: ISSUE } } });
  assert.match(bug, /## Evidence\n\n_None given\._/);
});

/* indie-chat generates files from fenced blocks such as ```xlsx, and the
   judging model quoted one inside a json string: the block must not end at
   that fence (a real feature request failed this way). */
test('a json verdict whose strings contain a Markdown fence is still read whole', () => {
  const answer = 'Reasoning...\n```json\n' + JSON.stringify({ type: 'feature', verdict: 'exists', confidence: 0.8,
    summary: 'files are only made from ```xlsx, ```docx and ```pdf blocks', reasons: ['see ```xlsx'] }, null, 2) + '\n```\n';
  const v = parseVerdict(answer);
  assert.equal(v.error, undefined);
  assert.equal(v.verdict.summary, 'files are only made from ```xlsx, ```docx and ```pdf blocks');
  assert.match(parseVerdict('```json\n{"verdict": "valid", "x": "a ```b\n').error, /does not parse/, 'an unclosed or broken block is still an error');
  const two = '```json\n{"verdict":"invalid"}\n```\nthen\n```json\n{"verdict":"unclear"}\n```';
  assert.equal(parseVerdict(two).verdict.verdict, 'unclear', 'the last block counts');
});


/* ---- postIssue: one more try when GitHub fails on its side */
const httpError = status => Object.assign(new Error('GitHub POST /repos/o/r/issues: ' + status), { status });
function fakeGitHub(answers, existing = []) {
  const calls = [];
  const gh = async (method, url, body) => {
    calls.push({ method, url, body });
    if (method === 'GET') return existing;
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { gh, calls };
}
const issueArgs = gh => ({ gh, repo: 'o/r', title: 'T', body: 'footer `fb_0123456789abcdef`', labels: ['validated-feedback', 'feedback'],
  reportId: 'fb_0123456789abcdef', wait: async () => {} });

test('postIssue: files once when GitHub answers', async () => {
  const { gh, calls } = fakeGitHub([{ number: 7 }]);
  assert.deepEqual(await postIssue(issueArgs(gh)), { number: 7 });
  assert.deepEqual(calls.map(c => c.method), ['POST']);
  assert.deepEqual(calls[0].body.labels, ['validated-feedback', 'feedback']);
});

test('postIssue: after a 5xx it looks for the issue, then tries once more', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const { gh, calls } = fakeGitHub([httpError(500), { number: 8 }]);
  assert.deepEqual(await postIssue(issueArgs(gh)), { number: 8 });
  assert.deepEqual(calls.map(c => c.method), ['POST', 'GET', 'POST']);
  assert.match(calls[1].url, /labels=validated-feedback&/);
});

test('postIssue: a 5xx that still created the issue is not filed twice', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const made = { number: 9, body: '- Report: `fb_0123456789abcdef`, sent ...' };
  const { gh, calls } = fakeGitHub([httpError(502)], [{ number: 3, body: 'other `fb_ffffffffffffffff`' }, made]);
  assert.equal(await postIssue(issueArgs(gh)), made);
  assert.deepEqual(calls.map(c => c.method), ['POST', 'GET']);
});

test('postIssue: a timeout or dropped connection counts as a GitHub-side failure', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const { gh, calls } = fakeGitHub([new Error('The operation was aborted due to timeout'), { number: 10 }]);
  assert.deepEqual(await postIssue(issueArgs(gh)), { number: 10 });
  assert.equal(calls.length, 3);
});

test('postIssue: a 4xx is not retried, and a second 5xx gives up', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const four = fakeGitHub([httpError(422)]);
  await assert.rejects(postIssue(issueArgs(four.gh)), /422/);
  assert.equal(four.calls.length, 1);
  const twice = fakeGitHub([httpError(500), httpError(503)]);
  await assert.rejects(postIssue(issueArgs(twice.gh)), /503/);
  assert.deepEqual(twice.calls.map(c => c.method), ['POST', 'GET', 'POST']);
});

test('the rubric asks for the issue in English, quoting app text as it is', () => {
  assert.match(RUBRIC, /in English, whatever the\s+language of the report/);
  assert.match(RUBRIC, /Quote text from the app's\s+interface/);
});
