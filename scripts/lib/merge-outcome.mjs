// What a failed `gh pr merge` actually means.
//
// `gh pr merge --squash --delete-branch` does two unrelated things in one
// command: it asks GitHub to squash-merge the PR (server-side, authoritative),
// and THEN it tidies up locally — check out the base branch, delete the local
// branch. Only the first half is the merge.
//
// This repository keeps ~30 worktrees and one of them is usually sitting on
// `main`, so the local half fails routinely with:
//
//   failed to run git: fatal: 'main' is already checked out at '…/.worktrees/x'
//
// `gh` reports that as a non-zero exit, and merge-pr.mjs used to print it as
// "merge refused by GitHub" — which it is not. The merge had already landed.
// It happened on #1168, #1169 and #1164, and the exit code was not even stable
// between them (0 once, 2 another time), so there is no signal in the exit code
// to pattern-match on. Nor is there one in the message: matching "already
// checked out" would break the moment `gh` reworded it, and would still say
// nothing about whether the merge landed.
//
// The gate no longer passes --delete-branch (see cleanUpRemoteBranch() in
// merge-gate.mjs), so that particular failure is gone — but any client-side
// error after a server-side squash has the same shape, so the rule stays:
//
// this does not classify the ERROR at all. It asks GitHub what the PR's
// state is afterwards and believes that instead. The error text survives only
// as a warning telling the operator what is left to clean up by hand.

/**
 * @typedef {object} MergeOutcome
 * @property {'merged'|'refused'|'unknown'} verdict
 * @property {string|null} mergeCommit  squash commit sha, when GitHub reported one
 * @property {string} cleanupWarning    local-cleanup failure to surface, '' when none
 */

/**
 * Decide whether a merge landed, from the `gh pr merge` result plus the PR
 * state read back afterwards. Pure — the caller does the I/O.
 *
 * @param {object}  args
 * @param {boolean} args.mergeOk       did `gh pr merge` exit zero
 * @param {string}  args.mergeDetail   its stderr/stdout, trimmed
 * @param {string|null} args.prState   `state` from a follow-up `gh pr view`,
 *                                     or null when that lookup itself failed
 * @param {string|null} [args.mergeCommit]  `mergeCommit.oid` from the same read
 * @returns {MergeOutcome}
 */
export function classifyMergeOutcome({ mergeOk, mergeDetail = '', prState, mergeCommit = null }) {
  // The happy path never needs the state read.
  if (mergeOk) return { verdict: 'merged', mergeCommit, cleanupWarning: '' }

  // `gh` failed. The PR's own state is the authority on whether that mattered.
  if (prState === 'MERGED') {
    return { verdict: 'merged', mergeCommit, cleanupWarning: mergeDetail.trim() }
  }

  // A state we could read and that is not MERGED: a real refusal.
  if (typeof prState === 'string' && prState.length > 0) {
    return { verdict: 'refused', mergeCommit: null, cleanupWarning: '' }
  }

  // We could not read the state (network, auth, rate limit). Do NOT guess in
  // either direction — claiming a refusal here is exactly the bug being fixed,
  // and claiming success would be worse.
  return { verdict: 'unknown', mergeCommit: null, cleanupWarning: mergeDetail.trim() }
}

// ── Merge queue mode ─────────────────────────────────────────────────────────────────────────────────
// When GitHub says the PR's base requires a merge queue (`pullRequest.isMergeQueueEnabled`), `gh pr merge` is no longer a merge: it
// would ask GitHub to "merge when ready", and refuses --delete-branch. The gate then ENQUEUES the head it judged instead
// (GraphQL `enqueuePullRequest` with `expectedHeadOid`, so GitHub refuses if the head moved since), and the queue does the merge.
// These are the reads and replies that path needs; the I/O stays in merge-gate.mjs / merge-hold.mjs.

/** One query: is a queue required on the PR's base, is the PR in it (and where), and how did the PR end. */
export const QUEUE_STATE_QUERY =
  'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){id state headRefOid isMergeQueueEnabled isInMergeQueue mergeQueueEntry{id state position}}}}'

/** `gh` argv for QUEUE_STATE_QUERY; gh fills {owner}/{repo} from the current repository. */
export function queueStateArgs(prNumber) {
  return ['api', 'graphql', '-f', `query=${QUEUE_STATE_QUERY}`, '-F', 'owner={owner}', '-F', 'name={repo}', '-F', `number=${Number(prNumber)}`]
}

/**
 * Read the queue state off the parsed GraphQL body. Fail closed: any field of the wrong type, a body with `errors`, or no pull
 * request returns null ("unreadable") — never "queue off".
 * @returns {{ id: string, state: 'OPEN'|'MERGED'|'CLOSED', head: string, enabled: boolean, inQueue: boolean, position: number|null } | null}
 */
export function parseQueueState(body) {
  if (!body || typeof body !== 'object' || (Array.isArray(body.errors) && body.errors.length > 0)) return null
  const pr = body.data?.repository?.pullRequest
  if (!pr || typeof pr !== 'object') return null
  if (typeof pr.id !== 'string' || pr.id === '') return null
  if (!['OPEN', 'MERGED', 'CLOSED'].includes(pr.state)) return null
  if (typeof pr.headRefOid !== 'string' || !/^[0-9a-f]{40}$/i.test(pr.headRefOid)) return null
  if (typeof pr.isMergeQueueEnabled !== 'boolean' || typeof pr.isInMergeQueue !== 'boolean') return null
  const entry = pr.mergeQueueEntry ?? null
  // The two views of "in the queue" must agree, or the read is not trusted.
  if ((entry !== null) !== pr.isInMergeQueue) return null
  if (entry !== null && typeof entry !== 'object') return null
  return {
    id: pr.id,
    state: pr.state,
    head: pr.headRefOid.toLowerCase(),
    enabled: pr.isMergeQueueEnabled,
    inQueue: pr.isInMergeQueue,
    position: entry !== null && Number.isInteger(entry.position) ? entry.position : null,
  }
}

export const ENQUEUE_MUTATION =
  'mutation($pullRequestId:ID!,$expectedHeadOid:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$pullRequestId,expectedHeadOid:$expectedHeadOid}){mergeQueueEntry{id state position}}}'

/** `gh` argv for the pinned enqueue (strings go as -f so they are never type-coerced). */
export function enqueueArgs(pullRequestId, headSha) {
  return ['api', 'graphql', '-f', `query=${ENQUEUE_MUTATION}`, '-f', `pullRequestId=${pullRequestId}`, '-f', `expectedHeadOid=${headSha}`]
}

/** The entry GitHub returned for an accepted enqueue: { position } (null when it did not say), or null when the reply is not an entry. */
export function parseEnqueue(body) {
  if (!body || typeof body !== 'object' || (Array.isArray(body.errors) && body.errors.length > 0)) return null
  const entry = body.data?.enqueuePullRequest?.mergeQueueEntry
  if (!entry || typeof entry !== 'object') return null
  return { position: Number.isInteger(entry.position) ? entry.position : null }
}

/** GitHub's refusal of a pinned enqueue whose head moved ("expected head oid does not match the current head oid", Phase 0 D1). */
export const isExpectedHeadRefusal = (text) => /expected head oid/i.test(String(text ?? ''))
