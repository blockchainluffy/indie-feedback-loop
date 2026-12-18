/* Workflow step: move the issue's card on the tracking board.
   Usage: node board.mjs start   -> Status "In Progress"
          node board.mjs end     -> "In Review" when the pull request
                                    was opened, otherwise "Blocked"
   Env: PROJECT_OWNER, PROJECT_NUMBER, BOARD_TOKEN (a token that can change
   projects: the caller's PROJECT_TOKEN, or a token of the board's GitHub App),
   GH_TOKEN (the job's github.token, only to look the issue up), ISSUE,
   GITHUB_REPOSITORY, and for "end" PR_OUTCOME (the outcome of the step that
   opens the pull request).

   The board is a view: the issue, its comments and the pull request are the
   record. So this step never fails the run. Whatever goes wrong becomes a
   warning in the run's log, and the step exits 0. */
import { createBoard } from '../lib/project.mjs';

export const START_STATUS = 'In Progress';

/* "success" only when the pull request step ran and passed; skipped (the fix
   was not proven), failed or missing all mean no pull request. */
export function endStatus(prOutcome) {
  return prOutcome === 'success' ? 'In Review' : 'Blocked';
}

/* The issue's node ID, which the project API needs, from its number. */
export async function issueNodeId({ repo, number, token, fetchImpl = fetch }) {
  const res = await fetchImpl(`https://api.github.com/repos/${repo}/issues/${number}`, {
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`could not read issue #${number}: ${res.status}`);
  const issue = await res.json();
  if (!issue.node_id) throw new Error(`issue #${number} has no node ID`);
  return issue.node_id;
}

export async function moveCard({ phase, env, fetchImpl = fetch }) {
  if (phase !== 'start' && phase !== 'end') throw new Error('usage: node board.mjs start|end');
  if (!env.PROJECT_OWNER || !env.PROJECT_NUMBER) return { skipped: 'no board configured' };
  if (!env.BOARD_TOKEN) throw new Error('no token for the board (project-token, or board-app-id and board-app-key)');
  const status = phase === 'start' ? START_STATUS : endStatus(env.PR_OUTCOME);
  const contentId = await issueNodeId({ repo: env.GITHUB_REPOSITORY, number: env.ISSUE, token: env.GH_TOKEN, fetchImpl });
  const board = createBoard({ token: env.BOARD_TOKEN, owner: env.PROJECT_OWNER, number: env.PROJECT_NUMBER, fetchImpl });
  await board.setStatus(contentId, status);
  return { status };
}

if (import.meta.filename === process.argv[1]) {
  try {
    const r = await moveCard({ phase: process.argv[2], env: process.env });
    console.log(r.skipped ? `board: skipped (${r.skipped})` : `board: issue #${process.env.ISSUE} is now "${r.status}"`);
  } catch (e) {
    console.log(`::warning::The tracking board was not updated: ${e.message}`);
  }
}
