/* The pure parts of the judge, kept apart so they can be tested without
   docker, git or a model: what a report must look like (the payload an app
   posts, version 1, contract/feedback-v1.md), how a verdict is read out of
   the model's answer, what a valid issue must contain
   (contract/issue-format.md), and how it becomes a GitHub issue. */
import { APP_ID } from './registry.js';
import { jsonBlock } from '../lib/json-block.mjs';

export const TEXT_MAX = 5000;
export const IMAGES_MAX = 3;
export const IMAGE_BYTES = 2 * 1024 * 1024;
export const CONTEXT_KEYS = ['view', 'agentName', 'appName', 'appTemplate', 'workspace', 'lang', 'theme', 'userAgent', 'viewport', 'path'];
export const VERDICTS = ['valid', 'invalid', 'unclear', 'duplicate', 'fixed_on_main', 'exists'];
/* What a report is about, decided by the judging model from the text (the
   form has no choice). Each type allows only some verdicts: a feature
   request cannot be "fixed on main", feedback is not checked against the
   code at all. A verdict without a type is a bug (older answers). */
export const TYPES = ['bug', 'feature', 'feedback'];
export const TYPE_VERDICTS = {
  bug: ['valid', 'invalid', 'unclear', 'duplicate', 'fixed_on_main'],
  feature: ['valid', 'invalid', 'unclear', 'duplicate', 'exists'],
  feedback: ['valid', 'invalid'],
};
/* One optional screen recording per report: its data URL type and the file
   extension it is stored under. */
export const VIDEO_BYTES = 25 * 1024 * 1024;
export const VIDEO_TYPES = { mp4: 'mp4', quicktime: 'mov', webm: 'webm' };

const str = (v, max) => typeof v === 'string' && v.length <= max;

/* Whether the bytes are the kind of file the type says. MP4 and MOV both
   start with an ISO media box whose type, at byte offset 4, is "ftyp"; WebM
   (Matroska) starts with the EBML magic 1A 45 DF A3. */
export function videoMatches(type, bytes) {
  if (type === 'webm') return bytes.length >= 4 && bytes.readUInt32BE(0) === 0x1a45dfa3;
  return bytes.length >= 8 && bytes.toString('latin1', 4, 8) === 'ftyp';
}

/* The same rules the box applies, checked again: the webhook is reachable by
   anyone who has the secret, and the id becomes a folder name. Returns the
   cleaned report or { error }. */
export function validateReport(b) {
  if (!b || typeof b !== 'object') return { error: 'not an object' };
  if (b.version !== 1) return { error: 'unsupported version' };
  if (typeof b.app !== 'string' || !APP_ID.test(b.app)) return { error: 'bad app (the Indie Box registry id)' };
  if (typeof b.id !== 'string' || !/^fb_[0-9a-f]{16}$/.test(b.id)) return { error: 'bad id' };
  if (!str(b.sentAt, 40) || Number.isNaN(Date.parse(b.sentAt))) return { error: 'bad sentAt' };
  if (!str(b.deployment, 200)) return { error: 'bad deployment' };
  if (!str(b.commit, 80) || !/^[\w.\-]+$/.test(b.commit)) return { error: 'bad commit' };
  const s = b.sender || {};
  if (!str(s.email, 254) || !str(s.role, 20)) return { error: 'bad sender' };
  const r = b.report || {};
  if (!str(r.what, TEXT_MAX) || !r.what.trim()) return { error: 'bad report.what' };
  if (r.expected != null && !str(r.expected, TEXT_MAX)) return { error: 'bad report.expected' };
  const images = Array.isArray(b.images) ? b.images : [];
  if (images.length > IMAGES_MAX) return { error: 'too many images' };
  const decoded = [];
  for (const img of images) {
    const m = typeof img === 'string' && /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(img);
    if (!m) return { error: 'bad image' };
    const bytes = Buffer.from(m[2], 'base64');
    if (bytes.length > IMAGE_BYTES) return { error: 'image too large' };
    decoded.push({ ext: m[1] === 'jpeg' ? 'jpg' : m[1], bytes });
  }
  let video = null;
  if (b.video != null) {
    const m = typeof b.video === 'string' && /^data:video\/(mp4|quicktime|webm);base64,([A-Za-z0-9+/=]+)$/.exec(b.video);
    if (!m) return { error: 'bad video (an MP4, MOV or WebM data URL)' };
    const bytes = Buffer.from(m[2], 'base64');
    if (bytes.length > VIDEO_BYTES) return { error: 'video too large' };
    if (!videoMatches(m[1], bytes)) return { error: 'the video is not the kind of file its type says' };
    video = { ext: VIDEO_TYPES[m[1]], bytes };
  }
  const c = b.context && typeof b.context === 'object' ? b.context : {};
  const context = {};
  for (const k of CONTEXT_KEYS) context[k] = typeof c[k] === 'string' ? c[k].slice(0, 300) : null;
  return {
    report: {
      version: 1, app: b.app, id: b.id, sentAt: b.sentAt, deployment: b.deployment, commit: b.commit,
      sender: { email: s.email, role: s.role },
      report: { what: r.what, expected: r.expected || '' },
      imageCount: decoded.length,
      video: video ? { ext: video.ext, bytes: video.bytes.length } : null,
      context,
    },
    images: decoded,
    video,
  };
}

/* pi's JSON mode prints one event per line. The answer is the text of the
   LAST turn_end (earlier ones are the turns that called tools), and its
   stopReason says whether the model finished or was cut off. */
export function lastTurn(jsonl) {
  let last = null;
  for (const line of String(jsonl).split('\n')) {
    if (!line.startsWith('{')) continue;
    let ev; try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type === 'turn_end' && ev.message) last = ev.message;
  }
  if (!last) return null;
  const text = (last.content || []).filter(c => c && c.type === 'text').map(c => c.text || '').join('');
  return { text, stopReason: last.stopReason || null, error: last.errorMessage || null };
}

/* The verdict is the LAST ```json block of the answer (jsonBlock, shared
   with the implementation agent: a ``` inside a json string does not end
   it). Anything the model wrote around it is ignored; anything missing or of
   the wrong kind makes the whole verdict an error rather than a guess. */
export { jsonBlock };
export function parseVerdict(text) {
  const block = jsonBlock(text);
  if (block.error) return { error: block.error };
  const v = block.value;
  if (!v || typeof v !== 'object') return { error: 'the verdict is not an object' };
  if (!VERDICTS.includes(v.verdict)) return { error: 'unknown verdict "' + String(v.verdict).slice(0, 40) + '"' };
  const type = v.type == null ? 'bug' : v.type;
  if (!TYPES.includes(type)) return { error: 'unknown type "' + String(type).slice(0, 40) + '"' };
  if (!TYPE_VERDICTS[type].includes(v.verdict)) return { error: `the verdict "${v.verdict}" does not apply to a ${type}` };
  const confidence = Number(v.confidence);
  const out = {
    type,
    verdict: v.verdict,
    confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : null,
    summary: typeof v.summary === 'string' ? v.summary.slice(0, 2000) : '',
    reasons: Array.isArray(v.reasons) ? v.reasons.filter(x => typeof x === 'string').map(x => x.slice(0, 1000)).slice(0, 20) : [],
    evidence: Array.isArray(v.evidence) ? v.evidence.filter(e => e && typeof e.file === 'string').slice(0, 20).map(e => ({
      file: e.file.slice(0, 300), line: Number.isInteger(e.line) ? e.line : null, note: typeof e.note === 'string' ? e.note.slice(0, 500) : '',
    })) : [],
  };
  if (v.verdict === 'duplicate') {
    const n = Number(v.duplicateOf);
    if (!Number.isInteger(n) || n <= 0) return { error: 'a duplicate needs duplicateOf (an issue number)' };
    out.duplicateOf = n;
  }
  if (v.verdict === 'valid') {
    const i = v.issue || {};
    if (typeof i.title !== 'string' || !i.title.trim()) return { error: 'a valid verdict needs issue.title' };
    if (typeof i.body !== 'string' || !i.body.trim()) return { error: 'a valid verdict needs issue.body' };
    out.issue = { title: i.title.trim().slice(0, 200), body: i.body.slice(0, 20000) };
    /* which repo the cause lives in, when the app is built on another one;
       feedback always goes to the feedback repository instead */
    out.fileIn = type !== 'feedback' && v.fileIn === 'upstream' ? 'upstream' : 'app';
  }
  return { verdict: out };
}

/* What a valid issue must contain (contract/issue-format.md), by type. A
   bug's "## Reproduction test" becomes a failing test and each ACn is checked
   against the fix, so a bug issue without them cannot be implemented and
   proven. A feature request has acceptance criteria too, but nothing to
   reproduce. Feedback only has to be readable. issueProblems returns null
   when the body is fine, else what is wrong. */
export const ISSUE_SECTIONS = ['Problem', 'Steps to reproduce', 'Expected / Actual', 'Cause', 'Acceptance criteria', 'Reproduction test', 'Scope'];
export const TYPE_SECTIONS = {
  bug: ISSUE_SECTIONS,
  feature: ['Need', 'Current behaviour', 'Proposal', 'Acceptance criteria', 'Scope'],
  feedback: ['Summary', 'What they said', 'Where they were'],
};
export const MAX_CRITERIA = 5;
export function issueProblems(body, type = 'bug') {
  const text = String(body || '');
  const heads = [...text.matchAll(/^##\s+(.+?)\s*$/gm)].map(m => m[1].toLowerCase());
  const missing = (TYPE_SECTIONS[type] || ISSUE_SECTIONS).filter(s => !heads.includes(s.toLowerCase()));
  if (missing.length) return 'the issue lacks ' + missing.map(s => '"## ' + s + '"').join(', ');
  if (type === 'feedback') return null;
  const section = name => {
    const m = new RegExp('^##\\s+' + name.replace(/[/]/g, '\\/') + '\\s*$([\\s\\S]*?)(?=^##\\s|(?![\\s\\S]))', 'mi').exec(text);
    return m ? m[1] : '';
  };
  const criteria = [...section('Acceptance criteria').matchAll(/\bAC(\d+)\b/g)].map(m => m[1]);
  const distinct = new Set(criteria);
  if (!distinct.size) return 'the acceptance criteria are not numbered AC1, AC2, ...';
  if (distinct.size > MAX_CRITERIA) return `more than ${MAX_CRITERIA} acceptance criteria`;
  if (type === 'feature') {
    if (/^```(?!text|console)/m.test(section('Proposal')) || /^```(?!text|console)/m.test(section('Scope'))) return 'the issue contains code in Proposal or Scope (no implementation code in an issue)';
    return null;
  }
  if (section('Reproduction test').trim().length < 40) return 'the reproduction test section is empty or too short to follow';
  if (/^```/m.test(section('Cause')) || /^```(?!text|console)/m.test(section('Scope'))) return 'the issue contains code in Cause or Scope (no fix code in an issue)';
  return null;
}
/* A valid verdict whose issue fails issueProblems is kept as unclear, with
   the reason, the same way an unconfirmed one is (settle below). */
export function checkIssue(v) {
  if (v.verdict !== 'valid') return v;
  const problem = issueProblems(v.issue && v.issue.body, v.type || 'bug');
  return problem ? { ...v, verdict: 'unclear', reason: 'the issue was not in the required format: ' + problem, unconfirmed: 'valid' } : v;
}

/* Where a valid verdict is filed, under which title and labels. Bugs and
   features go to the app's repository (or the one it is built on, when the
   cause is there); feedback goes to the shared feedback repository, with the
   app's repository name in front of the title so a reader sees which app it
   is about. Returns { repo: null } for feedback when no feedback repository
   is set: it is then kept on the judge. */
export function filing({ verdict, appRepo, upstreamRepo = null, feedbackRepo = null, label = 'validated-feedback' }) {
  const type = verdict.type || 'bug';
  const labels = [label, type];
  if (type === 'feedback') {
    const prefix = '[' + appRepo.split('/').pop() + ']';
    const title = verdict.issue.title.startsWith(prefix) ? verdict.issue.title : `${prefix} ${verdict.issue.title}`;
    return { repo: feedbackRepo || null, title: title.slice(0, 256), labels };
  }
  const repo = verdict.fileIn === 'upstream' && upstreamRepo ? upstreamRepo : appRepo;
  return { repo, title: verdict.issue.title, labels };
}

/* Creates the issue, with one more try when GitHub fails on its side: a 5xx
   answer, a timeout or a dropped connection. GitHub can answer 500 and still
   have created the issue, so before the second try it looks for an issue that
   already carries this report's id (renderIssue writes it in the footer) and
   returns that one instead of filing it twice. A 4xx (a wrong token, a missing
   repository) is not retried. gh(method, url, body) calls the GitHub API and
   throws an Error with .status for an HTTP error. */
export async function postIssue({ gh, repo, title, body, labels, reportId, wait = ms => new Promise(r => setTimeout(r, ms)) }) {
  const create = () => gh('POST', `/repos/${repo}/issues`, { title, body, labels });
  try {
    return await create();
  } catch (e) {
    const gitHubSide = e.status ? e.status >= 500 : true;
    if (!gitHubSide) throw e;
    console.warn(`${reportId}: GitHub failed to create the issue (${e.message.slice(0, 120)}), trying once more`);
    await wait(5000);
    const recent = await gh('GET', `/repos/${repo}/issues?state=all&labels=${encodeURIComponent(labels[0])}&sort=created&direction=desc&per_page=20`);
    const already = recent.find(i => !i.pull_request && String(i.body || '').includes('`' + reportId + '`'));
    return already || create();
  }
}

/* Whether a valid verdict may be filed. One run of the same model can call a
   borderline report valid and the next run invalid (it happened: 0.55 valid,
   then 0.70 invalid, on the same code and screenshot), so a filing needs the
   first run's confidence AND, when a second run was made, its agreement at
   confirmConfidence or more. Agreement is the signal; the second run's own
   certainty is held to a lower bar (a real bug was held back at 0.75 + 0.60),
   because a person reviews every issue before it is implemented. Anything
   short of that becomes unclear, keeping the first run's write-up. */
export function settle(first, second, minConfidence, confirmConfidence = minConfidence) {
  const conf = v => (typeof v.confidence === 'number' ? v.confidence : 0);
  if (first.verdict !== 'valid') return first;
  const unclear = why => ({ ...first, verdict: 'unclear', reason: why, unconfirmed: 'valid' });
  if (conf(first) < minConfidence) return unclear(`valid at confidence ${conf(first)}, below ${minConfidence}`);
  if (!second) return first;
  if (second.verdict !== 'valid') return unclear(`a second judgement said ${second.verdict}` + (second.summary ? ': ' + second.summary : (second.reason ? ': ' + second.reason : '')));
  if (conf(second) < confirmConfidence) return unclear(`the second judgement was valid at confidence ${conf(second)}, below ${confirmConfidence}`);
  return first;
}

/* "/repo/server.js", "/main/x" or "/upstream/x" -> which tree and the path in it. */
export function evidencePath(file) {
  const m = /^\/?(repo|main|upstream)\/(.+)$/.exec(file);
  return m ? { tree: m[1], path: m[2] } : { tree: 'repo', path: file.replace(/^\/+/, '') };
}

/* Text the model wrote goes onto GitHub, so a report that talked it into
   "@everyone" or "@some-maintainer" must not ping anyone. */
export const quietMentions = s => String(s).replace(/(^|[^\w`])@(?=[\w-])/g, '$1@​');

/* The issue a fixing agent will read: the model's write-up, the evidence as
   links at the exact commits that were judged, and a footer only the service
   writes (who reported it is never shown to the model). repos/shas name each
   tree: repo and main are the app's repo, upstream the one it is built on.
   videoFrames: how many frames of the screen recording were attached to the
   model's message (0 when the recording could not be read), or null without
   a recording. */
export function renderIssue({ verdict, report, repos, shas, judgedAt, videoFrames = null }) {
  const link = e => {
    let { tree, path } = evidencePath(e.file);
    if (tree === 'upstream' && !repos.upstream) tree = 'repo';
    const at = e.line ? '#L' + e.line : '';
    return `- [\`${tree === 'upstream' ? repos.upstream + ': ' : ''}${path}${e.line ? ':' + e.line : ''}\`](https://github.com/${repos[tree]}/blob/${shas[tree]}/${path}${at})` +
      (tree === 'main' ? ' (main)' : '') + (e.note ? ': ' + quietMentions(e.note) : '');
  };
  /* feedback is not judged against the code, so it has no evidence */
  const evidence = (verdict.type || 'bug') === 'feedback' ? [] :
    ['## Evidence', '', ...(verdict.evidence.length ? verdict.evidence.map(link) : ['_None given._']), ''];
  const lines = [
    quietMentions(verdict.issue.body.trim()),
    '',
    ...evidence,
    '---',
    '',
    '<details><summary>Feedback report</summary>',
    '',
    `- App: \`${report.app}\` ([${repos.repo}](https://github.com/${repos.repo}))` + (verdict.fileIn === 'upstream' && repos.upstream ? `, filed in ${repos.upstream} (the app is built on it)` : ''),
    `- Report: \`${report.id}\`, sent ${report.sentAt}`,
    `- Deployment: ${report.deployment}, commit \`${report.commit}\``,
    `- Reported by: ${report.sender.email} (${report.sender.role})`,
    `- Judged ${judgedAt} at \`${shas.repo.slice(0, 12)}\`` + (shas.main !== shas.repo ? ` and main \`${shas.main.slice(0, 12)}\`` : '') +
      (verdict.confidence != null ? `, confidence ${verdict.confidence}` : ''),
    report.imageCount ? `- ${report.imageCount} screenshot(s) kept on the judge with the report` : '- No screenshots',
    ...(videoFrames == null ? [] : [videoFrames > 0
      ? `- A screen recording kept on the judge with the report (${videoFrames} frame(s) shown to the judging model)`
      : '- A screen recording kept on the judge with the report (it could not be read, so it was not reviewed)']),
    '',
    '</details>',
  ];
  return lines.join('\n') + '\n';
}
