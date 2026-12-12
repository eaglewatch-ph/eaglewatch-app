// The merge gate's orchestration, with its I/O injected — `npm run merge`
// (scripts/merge-pr.mjs) is a thin CLI around runMergeGate().
//
// WHY THIS IS A LIBRARY
//
// The pure halves of the gate were tested (expected-checks, merge-freshness,
// merge-outcome), but the loop that strings them together was not: wait for
// the checks → judge them → ask whether they tested current main → wait,
// update the branch, block or merge. Every decision that loop makes is a
// reaction to what GitHub said a moment ago, and the cases that matter —
// a status rollup still showing the OLD head's green checks right after an
// update, an update-branch that `gh` reports as failed but that lands anyway,
// main moving again while we wait — only exist as sequences of responses.
// Taking the `gh` runner and the clock as arguments lets
// scripts/__tests__/merge-gate.test.ts replay those sequences exactly.
//
// Nothing here calls process.exit: a refusal or an environment error unwinds
// as a GateExit and comes back as { code }, so the CLI decides how to leave.
//
// Exit codes: 0 merged (or dry-run clean) · 1 blocked · 2 usage/environment error.

import {
  EXPECTED_CHECKS,
  expectedFor,
  REVIEW_CHECK,
  verdictFor,
  advisoryFailures,
  ADVISORY_CHECKS,
  collapseByName,
  FAILING_BUCKETS,
} from './expected-checks.mjs'
import { readHeadChecks, verifyApprovalReceipt } from './checks-read.mjs'
import { APPROVAL_LABELS } from '../pipeline/lib/guard-provenance.mjs'
import { parseFlakyTests } from './playwright-flaky.mjs'
import {
  classifyMergeOutcome,
  enqueueArgs,
  isExpectedHeadRefusal,
  parseEnqueue,
  parseQueueState,
  queueStateArgs,
} from './merge-outcome.mjs'
import { reviewCheckAt } from './review-check-policy.mjs'
import {
  HOLD_LABEL,
  LABEL_EVENTS_JQ,
  holdBlockers,
  holdRefusals,
  holdUnreadableReason,
  makeHoldOps,
  phtClockTime,
  queuedBehindReasons,
} from './merge-hold.mjs'
import {
  isTransientGhFailure,
  isRateLimitedGhFailure,
  TRANSIENT_BACKOFF_MS,
  RATE_LIMIT_BACKOFF_MS,
} from './gh-transient.mjs'
import {
  PR_FILES_CAP,
  parsePrFilesDetail,
  prFilesApiArgs,
  assessDisjointBehind,
  assessStaleChecks,
  freshnessVerdict,
  jobIdFromLink,
  nextFreshnessStep,
  parseBehindPolicy,
  parseTestedMerge,
} from './merge-freshness.mjs'

// How often the gate asks GitHub about CI. Several gates run at once on one
// account and share ONE API budget (a secondary rate limit killed several merges
// on 2026-10-06), so the interval is ADAPTIVE — see pollIntervalMs(): 15 s for
// the first 2 min (a quick workflow finishes here), 30 s until 10 min, then 60 s.
// POLL_INTERVAL_MS is the fast start; the 30-min timeout below is unchanged.
export const POLL_INTERVAL_MS = 15_000
export const POLL_TIMEOUT_MS = 30 * 60_000 // E2E is ~20 min when a PR opts in via label.

/**
 * How long to sleep between CI polls, given how long this wait has been going.
 * @param {number} elapsedMs
 * @returns {number}
 */
export function pollIntervalMs(elapsedMs) {
  if (elapsedMs < 2 * 60_000) return POLL_INTERVAL_MS
  if (elapsedMs < 10 * 60_000) return 2 * POLL_INTERVAL_MS
  return 4 * POLL_INTERVAL_MS
}

// ONE budget for every rate-limit wait in a gate run — gh() retries, the merge
// retry and the auth preflight all draw on it. Without it the layers stack (a
// 7-min backoff inside a read that is itself tried twice inside a poll …) and a
// run could sit for the better part of an hour on a limit that is not clearing.
// Once spent, a rate-limited call is asked once and returned/failed as such.
export const RATE_LIMIT_BUDGET_MS = 10 * 60_000
const BUDGET_NOTE = `GitHub rate limit outlasted the ${RATE_LIMIT_BUDGET_MS / 60_000}-min budget — nothing more was merged; re-run later`

// A rate limit that resets within this long is waited out (one announced sleep)
// instead of failing the preflight.
export const RATE_LIMIT_WAIT_MAX_MS = 10 * 60_000
// What `gh auth status` prints when it cannot reach GitHub's API because the
// account is rate limited — it reads like a logout but is not one.
const AUTH_STATUS_BLIP = /token in keyring is invalid|Failed to log in|rate limit/i
// Each update costs a full CI round; if main moves this often while we wait,
// a human should look rather than this script chasing it forever. 2 was too
// tight when several gates merge in parallel (main moved again 3× on 2026-10-06);
// --max-updates=N overrides it for one run.
export const MAX_BRANCH_UPDATES = 4
// Settle time before every update after the first: UPDATE_SETTLE_MS × updates
// already done (2 min, 4 min, 6 min…). Merges from parallel gates cluster, so
// main that moved again right after our update is usually still moving; waiting
// lets ONE update absorb several merges instead of this gate chasing each of
// them with a full CI round (the thing that blew through MAX_BRANCH_UPDATES).
// A plain sleep: it is not a rate-limit wait and does not draw on RATE_LIMIT_BUDGET_MS.
export const UPDATE_SETTLE_MS = 2 * 60_000
// Re-waits allowed when the checks read are not the current head's yet.
export const MAX_HEAD_WAITS = 3
// actions/checkout prints the merge it tested within the first few KB of a
// job log; a ranged read keeps this from downloading a whole Vitest log.
export const LOG_HEAD_BYTES = 128 * 1024

// After `gh pr ready`, the checks that skipped the draft are re-queued by the
// `ready_for_review` event — but not instantly. Until they appear, the head's
// only run of each obliged check is the draft-era skip, so the gate sees
// 'skipping' entries with nothing pending (once the new run exists, readChecks
// judges the latest run per check itself, so a draft-era skip can no longer
// shadow a finished ready run — see selectLatestRunPerCheck),
// and waitForChecks would return at once and judge the wrong runs. So wait for
// every obliged check to show up as something other than 'skipping' (pending
// counts), bounded so a workflow whose paths the PR does not touch cannot
// hang this forever — the verdict handles "never reported" properly anyway.
// If the deadline passes with a draft-era 'skipping' still standing, the
// verdict now REFUSES ("ended in state 'skipping'") rather than merging on the
// skipped run — re-run `npm run merge` once the ready-for-review run exists.
// A 'cancel' entry is not evidence of a run for THIS ready event either: converting a
// ready PR to draft cancels its in-flight runs (converted_to_draft, 2026-11), and
// readying it again on the same head would otherwise be judged on that cancelled
// run before the ready_for_review run is even queued. Same deadline; after it a
// genuinely cancelled run is still judged, and refused.
export const FRESH_CHECKS_TIMEOUT_MS = 2 * 60_000
// How long a FAILED `gh pr update-branch` still gets to show up as a new head:
// the update is accepted asynchronously and can land after `gh` reported an error.
export const FAILED_UPDATE_READBACK_MS = 30_000
export const UPDATE_READBACK_POLL_MS = 5_000

// The E2E job's name as `gh pr checks` reports it (e2e.yml's `jobs.e2e.name`).
const E2E_CHECK_NAME = 'Playwright suite'

// ── Labels the autonomous pipeline puts on a PR (added 2026-10-06) ──────────
//
// The ship/verify pipeline merges through this gate (`npm run merge -- <pr>
// --no-update --expect-head <sha>`) and communicates "do not merge this" the only
// way GitHub lets it: labels. The gate therefore has to honour them, because
// nothing else stops a PR whose review is outstanding from being merged — a
// label is a request, and this script is the one place that can turn it into a
// refusal. Matched case-insensitively (GitHub treats label names that way, and a
// `Needs-Human` that slipped past a case-sensitive test would be a hole).
//
//   awaiting-review   the cross-model review loop has not finished with this PR.
//   pipeline-blocked  the pipeline stopped this PR on purpose (a failed arbiter
//                     verdict, an unrecoverable verify, …).
//   needs-human       the pipeline hit a HARD STOP and wants a person. It blocks
//                     UNLESS the PR also carries `human-approved` AND that approval
//                     is genuine — the owner's path: they add the label, then run
//                     `npm run merge` themselves. A label alone is only a claim
//                     (anyone with write access, an agent included, can add it), so
//                     it counts only when ALL of these hold (humanApproval below,
//                     fail closed on any read error):
//                       1. the label is still on the PR,
//                       2. its LATEST `labeled` event was made by an approver
//                          (ci.approvers, else the owner of a user-owned repo), and
//                       3. the HEAD sha being merged carries a VERIFIED receipt
//                          status `pipeline-approval: human-approved` — the one the
//                          approver's `labeled` run of pipeline-guards.yml posts on
//                          that exact commit. Verified = the vendored
//                          scripts/pipeline/lib/guard-provenance.mjs rules (the run
//                          is the genuine, attempt-1, main-reachable pipeline-guards
//                          run about this PR and head, running when the receipt was
//                          posted) AND the run's verdict artifact records this label
//                          and this approver (checks-read.mjs verifyApprovalReceipt).
//                     The actor of the labeled event alone is no longer enough: a
//                     receipt is per sha, so an approval given to an older head never
//                     covers a newer one, and a receipt an agent forged (a status with
//                     a token, a spoofing run on a side branch) has no genuine artifact.
//                     The registered, always-obliged `Hard-stop scan` status — which
//                     carries the timing half — must still be green for this head
//                     (verdictFor). `test-change-approved` is not read here: it only
//                     steers the Test integrity guard, whose status is judged above.
export const LABEL_AWAITING_REVIEW = 'awaiting-review'
export const LABEL_PIPELINE_BLOCKED = 'pipeline-blocked'
export const LABEL_NEEDS_HUMAN = 'needs-human'
export const LABEL_HUMAN_APPROVED = 'human-approved'

/**
 * The reasons a PR's labels forbid merging it, `[]` when they allow it. Pure.
 * @param {string[]} names  label names as GitHub spells them
 * @param {number|string} prNumber  only for the "what to do" in each message
 * @param {{ ok: boolean, why?: string }} [approval]  the verdict of humanApproval(); needed
 *   only when both `needs-human` and `human-approved` are present. Absent = NOT approved
 *   (fail closed): a caller that forgot to look must not waive a hard stop.
 */
export function labelBlockers(names, prNumber, approval) {
  const have = new Set(names.map((n) => String(n).toLowerCase()))
  const out = []
  if (have.has(LABEL_AWAITING_REVIEW)) {
    out.push(
      `PR is labelled \`${LABEL_AWAITING_REVIEW}\` — a review is still outstanding. Finish it, then remove the ` +
        `label (\`gh pr edit ${prNumber} --remove-label ${LABEL_AWAITING_REVIEW}\`) and re-run.`,
    )
  }
  if (have.has(LABEL_PIPELINE_BLOCKED)) {
    out.push(
      `PR is labelled \`${LABEL_PIPELINE_BLOCKED}\` — the pipeline stopped it on purpose. Read its last comment, ` +
        `fix what blocked it, remove the label (\`gh pr edit ${prNumber} --remove-label ${LABEL_PIPELINE_BLOCKED}\`) ` +
        `and re-run.`,
    )
  }
  if (have.has(LABEL_NEEDS_HUMAN) && !have.has(LABEL_HUMAN_APPROVED)) {
    out.push(
      `PR is labelled \`${LABEL_NEEDS_HUMAN}\` and has no \`${LABEL_HUMAN_APPROVED}\`. A person has to decide: ` +
        `the owner adds \`${LABEL_HUMAN_APPROVED}\` (\`gh pr edit ${prNumber} --add-label ${LABEL_HUMAN_APPROVED}\`) ` +
        `and then runs \`npm run merge -- ${prNumber}\` themselves. The approval is recorded for the head commit ` +
        `when the label is added, so push first, review, then label.`,
    )
  }
  if (have.has(LABEL_NEEDS_HUMAN) && have.has(LABEL_HUMAN_APPROVED) && !approval?.ok) {
    out.push(
      `PR is labelled \`${LABEL_NEEDS_HUMAN}\` and carries \`${LABEL_HUMAN_APPROVED}\`, but the approval does not count: ` +
        `${approval?.why ?? 'it was not checked'}. Only an approver's \`${LABEL_HUMAN_APPROVED}\`, recorded as a verified receipt on this head, waives a hard stop — remove the ` +
        `label and have the owner add it (\`gh pr edit ${prNumber} --add-label ${LABEL_HUMAN_APPROVED}\`).`,
    )
  }
  return out
}

/**
 * The approvers configured in .claude/pipeline.yml (`ci.approvers`). EMPTY means "the
 * repo owner, for a user-owned repo", and nobody for an org-owned one. Since 2026-11-09
 * this repo is org-owned, so the owner is listed by login.
 * Kept in step with the YAML by a test (merge-gate.test.ts reads the file), because
 * this repo has no YAML parser to read it at run time.
 */
export const CONFIGURED_APPROVERS = ['ianjamila']

/**
 * The commit sha `--expect-head` takes: the FULL 40 hex characters, nothing
 * shorter. A 7-character prefix is a pin an attacker can satisfy: ~2^28 candidate
 * commits is minutes of GPU time, and a different commit that shares the prefix
 * would pass a prefix comparison. (Review finding, 2026-10-06; the first version of
 * this flag accepted 7-40 and compared by prefix.) The pipeline always has the full
 * sha, and the comparison below is EQUALITY.
 */
const EXPECT_HEAD_PATTERN = /^[0-9a-f]{40}$/i

/** Unwinds the gate with an exit code; caught in runMergeGate. */
class GateExit extends Error {
  constructor(code) {
    super(`merge gate exit ${code}`)
    this.code = code
  }
}

/**
 * @typedef {object} GhResult
 * @property {boolean} ok
 * @property {number} code
 * @property {string} out   stdout ('' when there was none)
 * @property {string} [err] stderr only ('' when gh printed none) — callers read it
 *   as gh's own output, so it must never be a Node error message
 * @property {string} [message] the spawn error's message; used only when a
 *   required call fails and stderr is empty
 *
 * @typedef {(args: string[], opts?: { maxBuffer?: number }) => GhResult} GhRunner
 *   Runs `gh <args>` synchronously and never throws.
 *
 * @typedef {object} GateClock
 * @property {() => number} now
 * @property {(ms: number) => Promise<void>} sleep
 * @property {(ms: number) => void} sleepSync  used by the short read retries
 *
 * @typedef {object} GateIo
 * @property {(...a: unknown[]) => void} log
 * @property {(...a: unknown[]) => void} warn
 * @property {(...a: unknown[]) => void} error
 */

/**
 * The real GhRunner, over child_process.execFileSync (passed in so a test can
 * stand in for it). `err` is gh's stderr and NOTHING else: callers read it as
 * gh's own words — readChecks() treats an empty stderr with empty stdout as "no
 * checks", and update-branch / merge fall back to stdout when it is empty — so
 * Node's "Command failed: gh …" must not leak into it. That message rides
 * separately, for the one place that wants it: aborting on a required call.
 *
 * @param {typeof import('node:child_process').execFileSync} execFileSync
 * @returns {GhRunner}
 */
export function execGh(execFileSync) {
  return (args, { maxBuffer } = {}) => {
    try {
      return {
        ok: true,
        code: 0,
        out: execFileSync('gh', args, {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          // Node's 1MB default is not enough for `gh run view --log` on the E2E
          // suite (~9,000 prefixed lines, ~1.5MB) — it throws ENOBUFS.
          ...(maxBuffer ? { maxBuffer } : {}),
        }),
      }
    } catch (err) {
      return {
        ok: false,
        code: typeof err.status === 'number' ? err.status : 1,
        out: err.stdout ? String(err.stdout) : '',
        err: (err.stderr || '').toString(),
        message: err.message,
      }
    }
  }
}

/**
 * Gate a PR and, when it passes, squash-merge it.
 *
 * @param {object} deps
 * @param {string[]} deps.argv   CLI arguments: `[<pr>] [--dry-run] [--no-update] [--strict-fresh] [--max-updates=N] [--expect-head <sha>]`
 * @param {GhRunner} deps.gh
 * @param {GateClock} deps.clock
 * @param {GateIo} [deps.io]
 * @param {readonly string[]} [deps.approvers]  who may approve; tests only (the CLI always uses CONFIGURED_APPROVERS)
 * @returns {Promise<{ code: 0 | 1 | 2 }>}
 */
export async function runMergeGate({ argv, gh: runGh, clock, io = console, approvers = CONFIGURED_APPROVERS }) {
  const g = makeGate(runGh, clock, io, approvers)
  try {
    await g.main(argv)
    return { code: 0 }
  } catch (e) {
    if (e instanceof GateExit) return { code: e.code }
    throw e
  }
}

function makeGate(runGh, clock, io, configuredApprovers = CONFIGURED_APPROVERS) {
  const sleep = (ms) => clock.sleep(ms)
  // The gate's own age, for the polls that are not inside a loop of their own.
  const startedAt = clock.now()
  // Cumulative rate-limit sleep, against RATE_LIMIT_BUDGET_MS (see there).
  let rateWaitSpent = 0
  let rateBudgetOutlasted = false
  let mergeAttempts = 0
  let mergeRateTries = 0
  // Transient merge failures across re-judges: the count must outlive attemptMerge(), or
  // every return to the outer loop would reset it and a persistent outage would never stop.
  let mergeTransientTries = 0
  // How long the next rate-limit wait is, given how many this caller has taken:
  // the schedule's step, clamped to what is left of the shared budget.
  function nextRateWait(tries) {
    const base = RATE_LIMIT_BACKOFF_MS[tries]
    if (base === undefined) return { wait: null, budget: false }
    const left = RATE_LIMIT_BUDGET_MS - rateWaitSpent
    if (left <= 0) {
      rateBudgetOutlasted = true
      return { wait: null, budget: true }
    }
    return { wait: Math.min(base, left), budget: false }
  }

  function fail(message) {
    io.error(`\nERROR  ${message}\n`)
    throw new GateExit(2)
  }

  function blocked(reasons) {
    io.error('\nMERGE BLOCKED')
    for (const r of reasons) io.error(`  • ${r}`)
    io.error(
      '\nFix the guard, push, and re-run. To merge anyway you must do it deliberately\n' +
        'in the GitHub UI — this script will not do it for you.\n',
    )
    throw new GateExit(1)
  }

  /** The abort text for a required call that failed (flags as set by gh()). */
  function failureMessage(args, res, attempts) {
    const text = (res.err || res.message || '').trim()
    if (res.rateLimited) {
      return (
        `GitHub rate limit (shared by every session): \`gh ${args.join(' ')}\` was still rate limited after ${attempts} attempt${attempts === 1 ? '' : 's'}:\n  ${text}\n\n` +
        (res.budgetSpent ? `  ${BUDGET_NOTE}.\n` : '') +
        '  This is a rate limit, not a logout. Nothing was merged — wait a few minutes and re-run.'
      )
    }
    return res.transient
      ? `\`gh ${args.join(' ')}\` kept failing with a transient GitHub error after ${attempts} attempts:\n  ${text}\n\n  Nothing was merged. GitHub looks unreachable or degraded — wait a minute and re-run.`
      : `\`gh ${args.join(' ')}\` failed:\n  ${text}`
  }

  /**
   * Run `gh`. A TRANSIENT failure (GitHub 5xx, a timeout, a dropped connection —
   * see scripts/lib/gh-transient.mjs) is retried after TRANSIENT_BACKOFF_MS; a
   * RATE LIMIT (a 403/429 that says so) after the much longer
   * RATE_LIMIT_BACKOFF_MS; anything else, including every other 4xx, comes
   * straight back on the first try.
   * `retry: false` is for calls that change GitHub (merge, update-branch) —
   * those decide for themselves whether repeating is safe. A result that is
   * still transient after the last retry carries `transient: true` so a caller
   * can say "GitHub is unreachable" instead of misreading it as a refusal; one
   * still rate limited carries `rateLimited: true` (set even with `retry: false`,
   * so such a caller can tell). `retryRateLimit: false` skips only the rate-limit
   * wait (the auth preflight probes instead of sleeping; post-merge cleanup must
   * never block). The waits come out of ONE gate-wide budget (RATE_LIMIT_BUDGET_MS);
   * a call that finds it spent is asked once and carries `budgetSpent: true`.
   */
  function gh(args, { allowFailure = false, maxBuffer, retry = true, retryRateLimit = true } = {}) {
    let res = runGh(args, maxBuffer ? { maxBuffer } : {})
    let attempts = 1
    let budgetSpent = false
    if (retry) {
      let transientTries = 0
      let rateTries = 0
      while (!res.ok) {
        const limited = retryRateLimit && isRateLimitedGhFailure(res)
        if (!limited && !isTransientGhFailure(res)) break
        let wait
        if (limited) {
          const next = nextRateWait(rateTries)
          if (next.wait === null) {
            budgetSpent = next.budget
            break
          }
          rateTries++
          rateWaitSpent += next.wait
          wait = next.wait
        } else {
          wait = TRANSIENT_BACKOFF_MS[transientTries++]
        }
        if (wait === undefined) break
        io.warn(
          limited
            ? `  GitHub rate limit (shared by every session) — waiting ${wait / 1000}s before retrying gh ${args.slice(0, 2).join(' ')}…`
            : `  gh ${args.slice(0, 2).join(' ')}: transient GitHub error, retrying in ${wait / 1000}s…`,
        )
        clock.sleepSync(wait)
        res = runGh(args, maxBuffer ? { maxBuffer } : {})
        attempts++
      }
    }
    const rateLimited = !res.ok && isRateLimitedGhFailure(res)
    const transient = retry && !res.ok && !rateLimited && isTransientGhFailure(res)
    const result = { ...res, out: res.out ?? '', err: res.err ?? '', transient, rateLimited, budgetSpent, attempts }
    if (!res.ok && !allowFailure) fail(failureMessage(args, result, attempts))
    return result
  }

  /**
   * Read a PR's merge state back after `gh pr merge` failed, to find out whether
   * the merge actually landed. Never calls fail() — a lookup that cannot answer
   * returns nulls, which classifyMergeOutcome() reports as 'unknown' rather than
   * guessing. Retried once because this runs immediately after a `gh` error and
   * the same transient (network, rate limit) may still be in effect.
   */
  function readMergeState(prNumber) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) clock.sleepSync(1_000)
      const res = gh(['pr', 'view', String(prNumber), '--json', 'state,mergeCommit'], {
        allowFailure: true,
      })
      if (res.rateLimited) break // gh() already waited what the budget allows; asking again would stack a second backoff
      if (!res.ok) continue
      try {
        const parsed = JSON.parse(res.out)
        if (typeof parsed.state !== 'string') continue
        return { state: parsed.state, oid: parsed.mergeCommit?.oid ?? null }
      } catch {
        // fall through to the retry; a body we cannot parse is not an answer
      }
    }
    return { state: null, oid: null }
  }

  // Provenance verdicts and already-printed warnings live for the whole run: the
  // gate polls every 15s and must not re-read one workflow run 120 times.
  const provenanceCache = new Map()
  const warnedAbout = new Set()

  /**
   * Is this PR's `human-approved` label a real approval FOR `headSha`? The latest `labeled`
   * event for it must have been made by an approver (CONFIGURED_APPROVERS, else the repo
   * owner of a user-owned repo), case-insensitively, AND `headSha` must carry a verified
   * `pipeline-approval: human-approved` receipt for that actor (verifyApprovalReceipt).
   * FAILS CLOSED: an unreadable events list, an unreadable owner, an org-owned repo with no
   * configured approvers, a label with no event, an actor GitHub no longer knows, or a
   * receipt that is missing, on another sha, or unverifiable all answer "no".
   * Only called when both needs-human and human-approved are present.
   * @returns {{ ok: boolean, why?: string }}
   */
  function humanApproval(prNumber, headSha) {
    let approvers = configuredApprovers.map((a) => a.toLowerCase())
    if (approvers.length === 0) {
      const owner = ghJson(['api', 'repos/{owner}/{repo}', '--jq', '{login: .owner.login, type: .owner.type}'])
      if (!owner || typeof owner.login !== 'string') {
        return { ok: false, why: 'could not read the repository owner to learn who may approve' }
      }
      if (owner.type !== 'User') {
        return { ok: false, why: `the repository is owned by ${owner.type ?? 'an unknown owner type'} and ci.approvers lists nobody` }
      }
      approvers = [owner.login.toLowerCase()]
    }
    const res = gh(
      [
        'api',
        '--paginate',
        `repos/{owner}/{repo}/issues/${prNumber}/events?per_page=100`,
        '--jq',
        LABEL_EVENTS_JQ,
      ],
      { allowFailure: true },
    )
    if (!res.ok) return { ok: false, why: `could not read the PR's label events (${(res.err || res.message || '').trim() || 'gh failed'})` }
    let latest = null
    for (const line of res.out.split('\n')) {
      const text = line.trim()
      if (!text) continue
      let ev
      try {
        ev = JSON.parse(text)
      } catch {
        return { ok: false, why: 'the PR\'s label events could not be parsed' }
      }
      if (typeof ev?.label !== 'string' || ev.label.toLowerCase() !== LABEL_HUMAN_APPROVED) continue
      const t = Date.parse(ev.created_at ?? '')
      const lt = latest ? Date.parse(latest.created_at ?? '') : -Infinity
      if (!latest || (Number.isNaN(t) ? -Infinity : t) > lt || ((Number.isNaN(t) ? -Infinity : t) === lt && (ev.id ?? 0) > (latest.id ?? 0))) latest = ev
    }
    if (!latest) return { ok: false, why: `no \`${LABEL_HUMAN_APPROVED}\` labeled event was found` }
    if (typeof latest.actor !== 'string' || !approvers.includes(latest.actor.toLowerCase())) {
      return {
        ok: false,
        why: `\`${LABEL_HUMAN_APPROVED}\` was last applied by ${latest.actor ? `"${latest.actor}"` : 'an unknown actor'}, who is not an approver (${approvers.join(', ')})`,
      }
    }
    return verifyApprovalReceipt(
      (args) => gh(args, { allowFailure: true }),
      { prNumber, headSha, label: LABEL_HUMAN_APPROVED, actor: latest.actor, actorAt: latest.created_at },
      provenanceCache,
    )
  }

  /** labelBlockers, with the approval looked up only when it can matter. `headSha` is the head being merged. */
  function labelProblems(names, prNumber, headSha) {
    const lower = names.map((n) => String(n).toLowerCase())
    const needsLook = lower.includes(LABEL_NEEDS_HUMAN) && lower.includes(LABEL_HUMAN_APPROVED)
    return labelBlockers(names, prNumber, needsLook ? humanApproval(prNumber, headSha) : undefined)
  }

  // ── merge-hold: the cooperative lock (scripts/lib/merge-hold.mjs says what it is and is not) ──
  // Kept OUT of labelBlockers/labelProblems: merge-audit replays the safety verdict, and an `--ignore-hold` merge
  // is not a bypass of it. Reads go through gh() (transient retries); a failed read is a refusal, never a pass.
  const holdOps = makeHoldOps({ gh: (args) => gh(args, { allowFailure: true }), clock })

  /** Refusal reasons for the other PRs' active holds ([] = clear). An unreadable list is itself a reason. */
  function holdProblems(prNumber) {
    const read = holdOps.readHolds()
    if (!read.ok) return [holdUnreadableReason(read.why)]
    const now = clock.now()
    return holdRefusals(holdBlockers({ prNumber, holds: read.holds, now }), now)
  }

  /**
   * A PR refused as STALE under --no-update / --expect-head takes its place in the queue: it acquires its own
   * hold (never under --dry-run, which performs no mutation), and when an OLDER hold exists the refusal says
   * so ("hold:queued-behind") so nobody updates the branch while that PR is still due to merge. Returns extra
   * refusal lines. A failing acquire only warns: the exit code is the stale refusal's.
   */
  function queueAfterStale(prNumber, { dryRun, ignoreHold }) {
    if (!dryRun) {
      const got = holdOps.acquire(prNumber)
      if (got.outcome === 'held' || got.outcome === 'kept') io.log(`\n${got.message}`)
      else io.warn(`\nWARNING  ${got.message}`)
    } else {
      io.log('\n--dry-run: a real run would take a merge-hold on this PR (its place in the queue); nothing was changed.')
    }
    if (ignoreHold) return []
    return queuedBehindLines(prNumber)
  }

  /** The "queued behind" lines for the holds ahead of this PR ([] = none, or unreadable — then it only warns). */
  function queuedBehindLines(prNumber) {
    const read = holdOps.readHolds()
    if (!read.ok) {
      io.warn(`\nWARNING  could not read the other merge-holds (${read.why}) — check \`npm run merge-hold -- --status\` before updating the branch.`)
      return []
    }
    const now = clock.now()
    return queuedBehindReasons(holdBlockers({ prNumber, holds: read.holds, now }), now)
  }

  function readChecks(prNumber) {
    // Judge every run on the PR's CURRENT head ourselves rather than asking
    // `gh pr checks`, whose name-dedupe picks arbitrarily on a started_at tie
    // (PR #1247 — see selectLatestRunPerCheck in scripts/lib/expected-checks.mjs
    // for the incident and the rule). Binding the read to the head SHA also means
    // a previous head's green can never appear here, whatever the status rollup
    // is still showing.
    const headSha = readHeadSha(prNumber)
    if (!headSha) fail(`could not read the head commit of PR #${prNumber} to look up its checks.`)
    const read = readHeadChecks((args) => gh(args, { allowFailure: true }), headSha, { cache: provenanceCache, prNumber })
    // A pipeline status that was IGNORED (wrong creator, or a run that is not the
    // main-reachable pipeline-guards workflow) is said out loud once — see
    // "Whose word counts" in expected-checks.mjs. Not silently dropped.
    for (const w of read.warnings ?? []) {
      if (!warnedAbout.has(w)) {
        warnedAbout.add(w)
        io.warn(`\nWARNING  ${w}`)
      }
    }
    if (read.verdict === 'unreadable') {
      fail(
        `could not read checks for PR #${prNumber} (head ${headSha.slice(0, 8)}):\n  ${read.detail}` +
          (rateBudgetOutlasted ? `\n\n  ${BUDGET_NOTE}.` : ''),
      )
    }
    // The head these checks belong to travels with them: freshness must be judged
    // for THIS head, not for whatever the head is by the time we get there.
    return { checks: collapseByName(read.checks), headSha }
  }

  // collapseByName lives in scripts/lib/expected-checks.mjs since 2026-09-15 so
  // the post-merge audit reads a check list exactly the way this gate does.

  async function waitForFreshChecks(prNumber, expected) {
    const waitStart = clock.now()
    const deadline = clock.now() + FRESH_CHECKS_TIMEOUT_MS
    const wanted = new Set(expected.map((e) => e.name))
    if (wanted.size === 0) return
    for (;;) {
      const { checks } = readChecks(prNumber)
      const fresh = new Set(
        checks.filter((c) => c.bucket !== 'skipping' && c.bucket !== 'cancel').map((c) => c.name),
      )
      const missing = [...wanted].filter((n) => !fresh.has(n))
      if (missing.length === 0) return
      if (clock.now() > deadline) {
        io.log(
          `\nNOTE  ${Math.round(FRESH_CHECKS_TIMEOUT_MS / 60_000)} min after marking ready, still no ` +
            `run for: ${missing.join(', ')} — judging what has reported.` +
            `\n  If those jobs sit queued on a ubicloud-* runner, move them back to GitHub-hosted: first add the ci-allowance:hold label to an open issue (README, Outage runbook), ` +
            `then npm run ci:runner -- hosted all --requeue`,
        )
        return
      }
      io.log(`  … waiting for the ready-for-review runs to start: ${missing.join(', ')}`)
      await sleep(pollIntervalMs(clock.now() - waitStart))
    }
  }

  async function waitForChecks(prNumber) {
    const waitStart = clock.now()
    const deadline = waitStart + POLL_TIMEOUT_MS
    let announced = false
    for (;;) {
      const { checks, headSha } = readChecks(prNumber)
      const pending = checks.filter((c) => c.bucket === 'pending')
      if (pending.length === 0) return { checks, headSha }
      if (clock.now() > deadline) {
        // We DO wait on advisory checks (you normally want the review to land),
        // but a hung one must not block the merge either — otherwise the same
        // outage just re-blocks here instead, one timeout later.
        const blocking = pending.filter((c) => !ADVISORY_CHECKS.has(c.name))
        if (blocking.length) {
          blocked([
            `checks still pending after ${Math.round(POLL_TIMEOUT_MS / 60_000)} min: ` +
              blocking.map((c) => c.name).join(', '),
          ])
        }
        io.log(
          `\nADVISORY  still pending after ${Math.round(POLL_TIMEOUT_MS / 60_000)} min, ` +
            `giving up on: ${pending.map((c) => c.name).join(', ')} — not blocking this merge.`,
        )
        return { checks, headSha }
      }
      if (!announced) {
        io.log(`\nWaiting for ${pending.length} check(s) to finish — Ctrl-C is safe.`)
        announced = true
      }
      io.log(`  … pending: ${pending.map((c) => c.name).join(', ')}`)
      await sleep(pollIntervalMs(clock.now() - waitStart))
    }
  }

  /**
   * A GREEN E2E run can still be hiding a broken test.
   *
   * playwright.config.ts sets `retries: 2` in CI, so a spec that fails two attempts
   * out of three is reported "flaky" and the run's conclusion is SUCCESS. That is
   * exactly how e2e/uir-stats.spec.ts:43 merged in #1048: it was in the `5 flaky`
   * list of the very run that gated its merge, and then hard-failed on every nightly
   * afterwards — the URL it asserts never landed, on any attempt, from day one.
   *
   * WARNING ONLY, never a gate. A genuine flake is common on this suite (the AWOL
   * specs flake most nights on dev-server connection drops) and blocking on one would
   * make this script unusable. The point is that the name is in front of you at merge
   * time instead of buried in a log nobody opens.
   */
  function reportFlakyTests(checks) {
    const e2e = checks.find((c) => c.name === E2E_CHECK_NAME)
    if (!e2e || e2e.bucket !== 'pass' || !e2e.link) return
    const runId = /\/actions\/runs\/(\d+)/.exec(e2e.link)?.[1]
    if (!runId) return
    const res = gh(['run', 'view', runId, '--log'], { allowFailure: true, maxBuffer: 64 * 1024 * 1024 })
    if (!res.ok || !res.out) return
    let flaky = []
    try {
      ;({ flaky } = parseFlakyTests(res.out))
    } catch {
      return // a parser that cannot read this log must not block a merge
    }
    if (flaky.length === 0) return
    io.log(
      `\nFLAKY  "${E2E_CHECK_NAME}" passed, but ${flaky.length} ` +
        `${flaky.length === 1 ? 'test' : 'tests'} only passed on a retry:`,
    )
    for (const t of flaky) io.log(`  ${t}`)
    io.log(
      '  Not blocking. But `retries: 2` means a test that fails 2 of 3 attempts still\n' +
        '  reports green — check any of these that touch your diff before merging.',
    )
  }

  // ── Freshness: did the green checks test against main's current tip? ──────
  // Every read here returns null when it cannot answer; freshnessVerdict() turns
  // a null into 'unknown', which the gate treats like stale — never like fresh.

  function ghJson(args, opts = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) clock.sleepSync(1_000)
      const res = gh(args, { allowFailure: true, ...opts })
      if (res.rateLimited) break // gh() already waited what the budget allows; asking again would stack a second backoff
      if (!res.ok) continue
      try {
        return JSON.parse(res.out)
      } catch {
        // an unparseable body is not an answer; retry, then give up
      }
    }
    return null
  }

  /**
   * Merge queue state of a PR (GraphQL; see parseQueueState in merge-outcome.mjs), or null when GitHub did not give a
   * well-formed answer. Callers treat null as "unknown", never as "no queue".
   */
  function readQueueState(prNumber) {
    return parseQueueState(ghJson(queueStateArgs(prNumber)))
  }

  /**
   * Put the PR in the merge queue, pinned to `headSha`: GitHub refuses when the head is no longer that commit (the same
   * pin `--match-head-commit` gives a direct merge). Never retried blind (a lost reply may hide an accepted enqueue): the
   * caller reads the queue back. -> { ok, position, expectedHead, detail, rateLimited, transient }
   */
  function enqueuePinned(prNumber, pullRequestId, headSha) {
    const res = gh(enqueueArgs(pullRequestId, headSha), { allowFailure: true, retry: false })
    const detail = (res.err || res.out || res.message || '').trim()
    let entry = null
    if (res.ok) {
      try {
        entry = parseEnqueue(JSON.parse(res.out))
      } catch {
        entry = null
      }
    }
    return {
      ok: res.ok && entry !== null,
      position: entry?.position ?? null,
      expectedHead: !res.ok && isExpectedHeadRefusal(detail),
      detail,
      rateLimited: isRateLimitedGhFailure(res),
      transient: isTransientGhFailure(res),
    }
  }

  /**
   * Does the PR's head branch still exist on GitHub? true / false, or null when
   * GitHub did not answer. `matching-refs` answers 200 with a list either way,
   * so "gone" is an empty match rather than a 404 we would have to recognise by
   * its message — and it is a PREFIX match, so only the exact ref counts.
   * @param {string} branch
   * @returns {boolean|null}
   */
  function remoteBranchExists(branch) {
    // Post-merge: the merge has landed, so a rate limit here only costs a warning — never a wait.
    const refs = ghJson(['api', `repos/{owner}/{repo}/git/matching-refs/heads/${branch}`], { retryRateLimit: false })
    if (!Array.isArray(refs)) return null
    return refs.some((r) => r?.ref === `refs/heads/${branch}`)
  }

  /**
   * Remove the merged PR's remote branch, never anything local.
   *
   * WHY NOT `gh pr merge --delete-branch`. That flag also tidies up LOCALLY —
   * checks out the base branch and deletes the local one — and the checkout
   * fails whenever another worktree holds main, which in this repo is nearly
   * always. Every such merge then ended in a WARNING (and, before
   * merge-outcome.mjs, a false "merge refused"), although nothing was wrong.
   * The remote branch is GitHub's job here (the repo has
   * delete_branch_on_merge on); this only checks, and deletes it over REST if
   * that setting is ever turned off. The local branch and worktree are left
   * for the operator, who decides when a worktree is finished with.
   * @param {string} branch
   * @returns {string} a warning, '' when the branch is gone
   */
  function cleanUpRemoteBranch(branch) {
    const exists = remoteBranchExists(branch)
    if (exists === null) {
      return `could not confirm the remote branch '${branch}' was deleted (GitHub did not answer).\n` +
        `  Check:  gh api repos/{owner}/{repo}/git/matching-refs/heads/${branch}`
    }
    if (!exists) return ''
    gh(['api', '-X', 'DELETE', `repos/{owner}/{repo}/git/refs/heads/${branch}`], { allowFailure: true, retry: false })
    // Believe the read-back, not the DELETE's exit code: a 422 because GitHub's
    // own auto-delete got there first is a success.
    if (remoteBranchExists(branch) === false) return ''
    return `remote branch '${branch}' still exists after the merge — delete it by hand:\n` +
      `  gh api -X DELETE repos/{owner}/{repo}/git/refs/heads/${branch}`
  }

  function readBaseTip(baseRef) {
    const ref = ghJson(['api', `repos/{owner}/{repo}/git/ref/heads/${baseRef}`])
    return typeof ref?.object?.sha === 'string' ? ref.object.sha : null
  }

  // Is the Cross-model review owed? The status is posted by pipeline-guards.yml from the BASE branch, which
  // reads main's ci.review_check, so the policy at main's CURRENT tip decides - not this checkout's REVIEW_CHECK
  // (scripts/lib/review-check-policy.mjs says why). An unreadable policy fails closed: owed. Known policies are
  // cached by tip sha (a commit's file never changes); the NOTE prints once per distinct message, not per poll.
  const reviewPolicyByTip = new Map()
  let lastReviewNote = null
  function decideReviewCheck(baseRef) {
    const tip = readBaseTip(baseRef)
    let policy = tip ? reviewPolicyByTip.get(tip) : undefined
    if (!policy) {
      policy = tip
        ? reviewCheckAt((args) => gh(args, { allowFailure: true }), tip)
        : { on: false, known: false, detail: `could not read the tip of ${baseRef}` }
      if (tip && policy.known) reviewPolicyByTip.set(tip, policy)
    }
    let note = null
    let reviewCheck = true
    if (!policy.known) {
      note = `NOTE: ${policy.detail} - the review check policy of ${baseRef} is unknown, so the Cross-model review is owed.`
    } else if (policy.on) {
      reviewCheck = true
      if (!REVIEW_CHECK) note = `NOTE: ${baseRef} has ci.review_check on but this checkout does not (stale?) - the Cross-model review is owed.`
    } else {
      reviewCheck = false
      if (REVIEW_CHECK) note = `NOTE: ${baseRef} has not turned ci.review_check on yet, so the Cross-model review is not owed for this merge.`
    }
    if (note && note !== lastReviewNote) io.log(note)
    if (note) lastReviewNote = note
    return reviewCheck
  }

  function readHeadContainsBase(baseTip, headSha) {
    if (!baseTip) return null
    const cmp = ghJson(['api', `repos/{owner}/{repo}/compare/${baseTip}...${headSha}`])
    return typeof cmp?.behind_by === 'number' ? cmp.behind_by === 0 : null
  }

  function readTestedMerge(link) {
    const jobId = jobIdFromLink(link)
    if (!jobId) return null
    const res = gh(
      ['api', '-H', `Range: bytes=0-${LOG_HEAD_BYTES - 1}`, `repos/{owner}/{repo}/actions/jobs/${jobId}/logs`],
      { allowFailure: true, maxBuffer: 64 * 1024 * 1024 },
    )
    return res.ok ? parseTestedMerge(res.out) : null
  }

  function readRunHead(link) {
    const jobId = jobIdFromLink(link)
    if (!jobId) return null
    const job = ghJson(['api', `repos/{owner}/{repo}/actions/jobs/${jobId}`])
    return typeof job?.head_sha === 'string' ? job.head_sha : null
  }

  function readHeadSha(prNumber) {
    const view = ghJson(['pr', 'view', String(prNumber), '--json', 'headRefOid'])
    return typeof view?.headRefOid === 'string' ? view.headRefOid : null
  }

  // What main changed between a base a check tested and main's tip now: the
  // compare API's status and file paths (a rename lists both names) and the paths it
  // REMOVED (status removed, or a rename's old name; null when a file carries no
  // status), or null when it cannot be read. One call per distinct base, kept for the whole run.
  const mainChangedCache = new Map()
  function readMainChanged(base, tip) {
    const key = `${base}...${tip}`
    if (!mainChangedCache.has(key)) {
      // A compare that sat out a rate limit may have answered minutes after it was asked,
      // about a main that has since moved on: never trust it (stale, as for any doubt).
      const spentBefore = rateWaitSpent
      const cmp = ghJson(['api', `repos/{owner}/{repo}/compare/${key}`], { maxBuffer: 64 * 1024 * 1024 })
      const waitedOutRateLimit = rateWaitSpent > spentBefore
      mainChangedCache.set(
        key,
        cmp && typeof cmp === 'object' && !waitedOutRateLimit
          ? {
              status: cmp.status,
              files: Array.isArray(cmp.files)
                ? cmp.files.flatMap((f) => [f?.filename, f?.previous_filename].filter((p) => typeof p === 'string'))
                : null,
              removed: Array.isArray(cmp.files) && cmp.files.every((f) => typeof f?.status === 'string')
                ? cmp.files.flatMap((f) => (f.status === 'removed' ? [f.filename] : typeof f.previous_filename === 'string' ? [f.previous_filename] : []))
                : null,
            }
          : null,
      )
    }
    return mainChangedCache.get(key)
  }

  // git trees by sha, for the whole run: a tree sha names its content forever, so a cached tree never goes stale.
  const treeCache = new Map()
  function readTree(sha) {
    if (treeCache.has(sha)) return treeCache.get(sha)
    const tree = ghJson(['api', `repos/{owner}/{repo}/git/trees/${sha}`])
    // A tree GitHub cut off (truncated) cannot say that an entry is missing; anything but a plain list is no answer.
    if (!tree || typeof tree !== 'object' || tree.truncated === true || !Array.isArray(tree.tree)) return null
    treeCache.set(sha, tree.tree)
    return tree.tree
  }

  /**
   * Is `dir` (slash-separated, no trailing slash) a directory in the commit `tip`? true / false, or null when GitHub
   * did not give a usable answer. The git trees API answers 200 for a known sha, so "absent" is an entry missing from a
   * tree we read rather than a 404 we would have to recognise by its message (as remoteBranchExists does for refs).
   * Each segment must match an entry's name EXACTLY (case and all) and be a tree: a case-only difference reads as absent,
   * which refuses the PR (fail closed). Walks the root tree of `tip` (a commit sha resolves to its tree) one level per segment.
   * @param {string} tip
   * @param {string} dir
   * @returns {boolean|null}
   */
  function dirExistsAt(tip, dir) {
    let sha = tip
    for (const segment of String(dir).split('/')) {
      const entries = readTree(sha)
      if (entries === null) return null
      const entry = entries.find((e) => e && e.path === segment && e.type === 'tree')
      if (!entry) return false
      if (typeof entry.sha !== 'string' || entry.sha === '') return null
      sha = entry.sha
    }
    return true
  }

  /**
   * A 'stale' verdict where main has moved only in ways the stale checks cannot
   * see (see assessStaleChecks) needs no branch update. Logs one line per check
   * it judges. true = every stale check still stands. Any doubt is false.
   * prFiles MUST be the file list of the head being judged (see readPrFilesAt).
   */
  function staleChecksStillStand(fresh, prFiles, baseRef) {
    if (fresh.verdict !== 'stale' || !fresh.onlyOlderMain || !fresh.staleChecks?.length) return false
    const mainChangedFilesByBase = {}
    for (const { base } of fresh.staleChecks) {
      mainChangedFilesByBase[base] = readMainChanged(base, fresh.baseTip)
    }
    const verdicts = assessStaleChecks({
      staleChecks: fresh.staleChecks,
      prFiles,
      mainChangedFilesByBase,
      expectedChecks: EXPECTED_CHECKS,
    })
    for (const v of verdicts) {
      io.log(v.valid ? `FRESH ENOUGH  "${v.name}": ${v.why}` : `STILL STALE  "${v.name}": ${v.why}`)
    }
    if (!verdicts.every((v) => v.valid)) return false
    // The verdicts are about main's tip as it was when the comparisons started. If main has
    // moved since, they say nothing about what would land now: take the update path.
    const tipNow = readBaseTip(baseRef)
    if (tipNow !== fresh.baseTip) {
      io.log(`\nmain moved again while its new commits were being read (${tipNow ? tipNow.slice(0, 8) : 'tip unreadable'}, was ${fresh.baseTip.slice(0, 8)}) — not skipping the update.`)
      return false
    }
    return true
  }

  /**
   * A 'stale' verdict on a run that may NOT update the branch (--no-update / --expect-head): is the PR still
   * mergeable because main's new commits are disjoint from it? The gate's half of the claude-pipeline's
   * `merge.behind_base: disjoint` rule (assessDisjointBehind says what it checks and why). The policy is main's
   * tip's copy of the pipeline config, read through the API by sha - never this checkout's or the PR's file - and
   * the verdict is void if main moved while it was read. Logs one line either way. Any doubt is false.
   * prFiles / prAdded MUST be the file list (and the added subset) of the head being judged (see readPrFilesAt).
   */
  function behindDisjointStands(fresh, prFiles, prAdded, pr) {
    if (fresh.verdict !== 'stale' || !fresh.onlyOlderMain || !fresh.staleChecks?.length) return false
    const refuse = (why) => {
      io.log(`BEHIND, NOT ACCEPTED (merge.behind_base: disjoint): ${why}`)
      return false
    }
    const res = gh(
      ['api', `repos/{owner}/{repo}/contents/.claude/pipeline.yml?ref=${fresh.baseTip}`, '-H', 'Accept: application/vnd.github.raw'],
      { allowFailure: true },
    )
    const policy = parseBehindPolicy(res.ok ? res.out : null)
    if (!policy.ok) return refuse(policy.reason)
    const bases = [...new Set(fresh.staleChecks.map((c) => c.base))]
    const mainChangedFilesByBase = {}
    for (const base of bases) mainChangedFilesByBase[base] = readMainChanged(base, fresh.baseTip)
    // Mergeability as GitHub says it NOW (the view read at the start may be half an hour old).
    const state = ghJson(['pr', 'view', String(pr.number), '--json', 'mergeable,mergeStateStatus'])
    const verdict = assessDisjointBehind({
      policy,
      mergeable: state?.mergeable,
      mergeStateStatus: state?.mergeStateStatus,
      prFiles,
      prAdded,
      dirExistsAtTip: (dir) => dirExistsAt(fresh.baseTip, dir),
      bases,
      mainChangedFilesByBase,
    })
    if (!verdict.ok) return refuse(verdict.why)
    const tipNow = readBaseTip(pr.baseRefName)
    if (tipNow !== fresh.baseTip) {
      return refuse(`main moved again while its new commits were being read (${tipNow ? tipNow.slice(0, 8) : 'tip unreadable'}, was ${fresh.baseTip.slice(0, 8)})`)
    }
    io.log(
      `BEHIND, ACCEPTED (merge.behind_base: disjoint in main's .claude/pipeline.yml): main's ${verdict.mainFiles} new file(s) since ` +
        `${bases.map((b) => b.slice(0, 8)).join(', ')} touch none of this PR's files or how its checks run.`,
    )
    return true
  }

  /**
   * EVERY path the PR changes AT `head`. `gh pr view --json files` stops at the first 100, so
   * a check owed only by file 101+ (a migration → the replay guards) would never be required;
   * this pages through GET pulls/<n>/files instead. That endpoint does not say which head it
   * listed, so the head is read just before (unless the caller just read it: `headKnown`) and
   * just after, and the list only counts if both reads name `head`.
   * GitHub stops the endpoint at PR_FILES_CAP files: a list that long is still returned (callers
   * treat it as possibly cut off) but is warned about here.
   * `added` (the paths the PR adds; null when unknown) comes from the same read, so it is bound to the same head.
   * @returns {{ files: string[], added: string[] | null } | { movedTo: string } | { failed: true }}
   */
  function readPrFilesBound(prNumber, head, { headKnown = false } = {}) {
    if (!headKnown) {
      const before = readHeadSha(prNumber)
      if (!before) return { failed: true }
      if (before !== head) return { movedTo: before }
    }
    const res = gh(prFilesApiArgs(prNumber), { allowFailure: true, maxBuffer: 64 * 1024 * 1024 })
    if (!res.ok) return { failed: true }
    const detail = parsePrFilesDetail(res.out)
    if (!detail) return { failed: true }
    const { files, added } = detail
    const after = readHeadSha(prNumber)
    if (!after) return { failed: true }
    if (after !== head) return { movedTo: after }
    if (files.length >= PR_FILES_CAP) {
      io.warn(
        `  WARN  the PR lists ${files.length} files, GitHub's cap for this endpoint (${PR_FILES_CAP}) — the list may be cut off, ` +
          'so the checks it obliges were derived from a capped list: none is dropped on its strength, and no database-only skip is taken.',
      )
    }
    return { files, added }
  }

  /** The PR's complete changed paths (and the added subset) AT `head`, or null when they cannot be tied to it. */
  function readPrFilesAt(prNumber, head) {
    const read = readPrFilesBound(prNumber, head)
    return 'files' in read ? read : null
  }

  function assessFreshness(pr, headSha, expected, checks, { queueMode = false } = {}) {
    const byName = new Map(collapseByName(checks).map((c) => [c.name, c]))
    // A commit STATUS (reportedBy: 'status' — the pipeline-guards verdicts) has no
    // job record, so there is no `head_sha` to bind it through and no checkout log
    // that says which main it saw. It does not need either: it was read from
    // `commits/<headSha>/statuses`, i.e. it is bound to the head by the very
    // endpoint it came from, and pipeline-guards judges the PR's diff against its
    // base itself rather than testing a merge commit. Left in, jobIdFromLink()
    // would return null for its run-level target_url and every PR would read
    // 'unbound' forever.
    const tested = expected
      .filter((e) => e.reportedBy !== 'status')
      .map((e) => byName.get(e.name))
      .filter((c) => c && c.bucket === 'pass')
    if (queueMode) {
      // The queue tests the merge itself on its own commit, so a check that ran against an older main is no block and main's tip is
      // not compared. A green that belongs to ANOTHER head still is: it says nothing about what is being enqueued.
      const unbound = tested
        .map((c) => ({ name: c.name, runHead: readRunHead(c.link) }))
        .filter((t) => t.runHead !== headSha)
      if (unbound.length) {
        return {
          verdict: 'unbound',
          why: unbound
            .map((t) =>
              t.runHead
                ? `"${t.name}" is green for head ${t.runHead.slice(0, 8)}, not the PR's ${headSha.slice(0, 8)}`
                : `could not read which head "${t.name}" ran on`,
            )
            .join('; '),
          baseTip: null,
        }
      }
      return { verdict: 'fresh', why: 'merge queue on: GitHub tests the merge on the queue commit, so main\'s tip is not compared', baseTip: null }
    }
    const baseTip = readBaseTip(pr.baseRefName)
    const headContainsBase = readHeadContainsBase(baseTip, headSha)
    const verdict = freshnessVerdict({
      baseTip,
      headSha,
      headContainsBase,
      // Every check is bound to the head through its job record; the log is only
      // read when the cheap exact answer (head contains the tip) did not settle it.
      tested: tested.map((c) => ({
        name: c.name,
        runHead: readRunHead(c.link),
        ...(headContainsBase === true ? {} : { tested: readTestedMerge(c.link) }),
      })),
    })
    return { ...verdict, baseTip }
  }

  /**
   * Merge the base into the PR branch server-side, and return the new head sha.
   * Read back rather than trusting the exit code: the update can land while `gh`
   * still reports a failure (see scripts/lib/merge-outcome.mjs).
   */
  async function updateBranch(prNumber, oldHead) {
    const res = gh(['pr', 'update-branch', String(prNumber)], { allowFailure: true, retry: false })
    // A failed call still gets a short look: the update is accepted
    // asynchronously and can land after `gh` has already reported an error.
    const deadline = clock.now() + (res.ok ? FRESH_CHECKS_TIMEOUT_MS : FAILED_UPDATE_READBACK_MS)
    for (;;) {
      const head = readHeadSha(prNumber)
      if (head && head !== oldHead) return head
      if (clock.now() > deadline) {
        blocked([
          `could not bring the branch up to date with main` +
            (res.ok ? ' (the new head never appeared).' : `:\n    ${(res.err || res.out).trim()}`) +
            `\n    Merge or rebase main into it by hand (a conflict needs a human), push, and re-run.`,
        ])
      }
      await sleep(UPDATE_READBACK_POLL_MS)
    }
  }

  function printChecks(checks) {
    if (checks.length) {
      io.log('\nChecks:')
      for (const c of checks.sort((a, b) => a.name.localeCompare(b.name))) {
        const mark = FAILING_BUCKETS.has(c.bucket)
          ? ADVISORY_CHECKS.has(c.name)
            ? 'fail:adv' // red, but advisory — see ADVISORY_CHECKS
            : 'FAIL'
          : c.bucket === 'pass'
            ? 'pass'
            : c.bucket
        io.log(`  [${mark.padEnd(8)}] ${c.name}`)
      }
    } else {
      io.log('\nChecks: none reported.')
    }
  }

  /**
   * `[<pr>] [--dry-run] [--no-update] [--strict-fresh] [--max-updates=N] [--expect-head <sha> | --expect-head=<sha>] [--ignore-hold --reason <text>]`.
   *
   * `--expect-head` TAKES A VALUE, which is why this is no longer
   * `argv.filter(a => !a.startsWith('--'))`: that read the sha as the PR number
   * (`--expect-head abc123 758` -> two positionals, "expected at most one PR
   * number"; `758 --expect-head abc123` -> the PR looked up as "abc123"). Every
   * other flag is a switch (`--max-updates=N` carries its value inline). An UNKNOWN `--flag` is now a usage error, where it used
   * to be dropped silently: a typo'd `--expect-hed` would otherwise merge with no
   * head pin at all, which is the one thing the pipeline passes it to prevent.
   */
  function parseArgs(argv) {
    const out = { dryRun: false, noUpdate: false, expectHead: null, ignoreHold: false, reason: null, positional: [] }
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i]
      if (a === '--dry-run') out.dryRun = true
      else if (a === '--no-update') out.noUpdate = true
      else if (a === '--ignore-hold') out.ignoreHold = true
      else if (a === '--reason' || a.startsWith('--reason=')) {
        if (out.reason !== null) fail('--reason given twice')
        const value = a === '--reason' ? argv[++i] : a.slice('--reason='.length)
        if (typeof value !== 'string' || !value.trim()) fail('--reason needs the text to leave on the PR, e.g. --reason "hold abandoned, owner away"')
        out.reason = value.trim()
      }
      else if (a === '--strict-fresh' || a.startsWith('--max-updates')) {
        // validated where they are read, in main()
      }
      else if (a === '--expect-head' || a.startsWith('--expect-head=')) {
        if (out.expectHead !== null) fail('--expect-head given twice')
        let value
        if (a === '--expect-head') {
          value = argv[i + 1]
          i++
        } else {
          value = a.slice('--expect-head='.length)
        }
        if (typeof value !== 'string' || !EXPECT_HEAD_PATTERN.test(value)) {
          fail(
            `--expect-head needs the FULL 40-hex commit sha of the PR head you reviewed (an abbreviated sha ` +
              `is a pin a colliding commit could satisfy), got ` +
              `${value === undefined ? 'nothing' : JSON.stringify(value)}.\n` +
              `  usage: npm run merge -- <pr> --expect-head <sha>`,
          )
        }
        out.expectHead = value.toLowerCase()
      } else if (a.startsWith('--')) {
        fail(`unknown option ${a}. Known: --dry-run, --no-update, --strict-fresh, --max-updates=N, --expect-head <sha>, --ignore-hold --reason <text>.`)
      } else {
        out.positional.push(a)
      }
    }
    return out
  }

  /** Label names off a `gh pr view --json labels` value; null when it is not the shape gh returns. */
  function labelNames(labels) {
    if (!Array.isArray(labels)) return null
    const names = labels.map((l) => (typeof l === 'string' ? l : l?.name))
    return names.every((n) => typeof n === 'string') ? names : null
  }

  /**
   * One round of merging the judged head. Returns { merge, after } once the
   * outcome is settled (merged, refused, or unreadable — main() classifies it),
   * or { recheck: true } after sitting out a RATE LIMIT or a TRANSIENT error with the
   * PR still OPEN.
   *
   * --match-head-commit: merge the head that was just judged, or nothing. A
   * push between the verdict and this call would otherwise land unchecked.
   * (main itself can still move in those few seconds; the post-merge audit and
   * the broken-main tripwire are the net for that window.) A rate limit is
   * different: the wait is minutes, so main CAN move meanwhile — hence the
   * recheck, which sends the caller back through the freshness verdict. A transient
   * backoff is seconds, but the pin covers only the head — not main, not the labels —
   * so it takes the same road: nothing is merged on what was judged before the wait.
   *
   * A transient error on THIS call is the dangerous kind: the squash may have
   * landed before the response was lost. So never repeat it blind — read the
   * PR back first. MERGED → done (no second call). OPEN → the error really did
   * stop the merge, so repeating is safe (--match-head-commit still pins the
   * judged head) — after the caller has re-judged checks, main and labels. Unreadable → 'unknown', never a guess in either direction.
   * Anything that is not a transient error or a rate limit (422, not mergeable,
   * conflict…) is a refusal and is not repeated.
   */
  async function attemptMerge(pr, headSha) {
    io.log(`Merging PR #${pr.number} (squash; GitHub removes the branch)…`)
    let merge
    let after = { state: null, oid: null }
    for (;;) {
      merge = gh(
        // No --delete-branch: see cleanUpRemoteBranch() for why gh must not touch the local checkout.
        ['pr', 'merge', String(pr.number), '--squash', '--match-head-commit', headSha],
        { allowFailure: true, retry: false },
      )
      mergeAttempts++
      // A non-zero `gh pr merge` does NOT mean the merge was refused — the squash
      // is server-side, and a client-side error after it (it used to be the
      // local base-branch checkout) says nothing about whether it landed. Ask
      // GitHub what the PR's state is now rather than reading anything into the
      // exit code.
      // See scripts/lib/merge-outcome.mjs for why neither the code nor the message
      // is trustworthy here.
      after = merge.ok ? { state: null, oid: null } : readMergeState(pr.number)
      const stillOpen = after.state === 'OPEN'
      const limited = isRateLimitedGhFailure(merge)
      if (merge.ok || !stillOpen || !(limited || isTransientGhFailure(merge))) break
      const detail = (merge.err || merge.out).trim()
      if (limited) {
        const next = nextRateWait(mergeRateTries)
        if (next.wait === null) {
          fail(
            next.budget
              ? `merge: ${BUDGET_NOTE}; PR #${pr.number} is still OPEN:\n  ${detail}\n\n  This is a rate limit, not a logout. Nothing was merged — wait a few minutes and re-run \`npm run merge -- ${pr.number}\`.`
              : `merge was still rate limited by GitHub (shared by every session) after ${mergeAttempts} attempts; PR #${pr.number} is still OPEN:\n` +
                  `  ${detail}\n\n  This is a rate limit, not a logout. Nothing was merged — wait a few minutes and re-run \`npm run merge -- ${pr.number}\`.`,
          )
        }
        mergeRateTries++
        rateWaitSpent += next.wait
        io.warn(
          `  merge: GitHub rate limit (shared by every session), PR still OPEN — waiting ${next.wait / 1000}s, then re-checking the checks and main before trying again…`,
        )
        await sleep(next.wait)
        return { recheck: true }
      }
      const wait = TRANSIENT_BACKOFF_MS[mergeTransientTries++]
      if (wait === undefined) {
        fail(
          `merge kept failing with a transient GitHub error after ${mergeTransientTries} attempts; PR #${pr.number} is still OPEN:\n` +
            `  ${detail}\n\n  Nothing was merged. Wait a minute and re-run \`npm run merge -- ${pr.number}\`.`,
        )
      }
      io.warn(
        `  merge: transient GitHub error, PR still OPEN — retrying in ${wait / 1000}s, after re-checking the checks, main and labels…`,
      )
      await sleep(wait)
      return { recheck: true }
    }
    return { merge, after }
  }

  /**
   * Queue mode's counterpart of attemptMerge: enqueue the judged head instead of merging it. Returns
   *   { queued: true, position }   GitHub's queue shows the PR at exactly `headSha`;
   *   { merged: true }             the PR is already merged;
   *   { recheck: true }            sat out a RATE LIMIT or a TRANSIENT error with the PR in neither state (the caller re-judges: nothing is
   *                                enqueued on what was judged before a wait, exactly as attemptMerge does);
   * or ends the run: expected-head refusal / not confirmed → exit 1, state unreadable after a failed call → exit 2.
   *
   * A failed enqueue is never repeated blind: the reply may have been lost after GitHub accepted it, so the queue is read first.
   */
  async function attemptEnqueue(pr, queue, headSha) {
    io.log(`Enqueuing PR #${pr.number} at head ${headSha} (GitHub refuses if the head is no longer that commit)…`)
    const sent = enqueuePinned(pr.number, queue.id, headSha)
    mergeAttempts++
    if (sent.expectedHead) {
      blocked([
        `GitHub refused the enqueue: the PR head is no longer ${headSha.slice(0, 12)} (${sent.detail}). It was pushed to after the verdict — review the new head and re-run.`,
      ])
    }
    // A good reply gets a window for the entry to show; a failed one a single look (it may have been accepted before the reply was lost).
    const deadline = clock.now() + (sent.ok ? FAILED_UPDATE_READBACK_MS : 0)
    let unreadable = false
    for (;;) {
      const st = readQueueState(pr.number)
      unreadable = st === null
      if (st !== null) {
        if (st.state === 'MERGED') return { merged: true }
        if (st.state === 'CLOSED') blocked([`PR #${pr.number} was closed while it was being enqueued.`])
        if (st.inQueue) {
          if (st.head !== headSha) {
            blocked([
              `the merge queue holds PR #${pr.number} at ${st.head.slice(0, 12)}, not the ${headSha.slice(0, 12)} whose checks were judged. Nothing more was done — review the queue entry.`,
            ])
          }
          return { queued: true, position: st.position ?? sent.position }
        }
      }
      if (clock.now() >= deadline) break
      await sleep(UPDATE_READBACK_POLL_MS)
    }
    if (sent.ok) {
      blocked([
        unreadable
          ? `GitHub accepted the enqueue of PR #${pr.number}, but the queue could not be read back to confirm it. Re-run: an already queued PR is reported, never enqueued twice.`
          : `GitHub accepted the enqueue of PR #${pr.number}, but the merge queue does not show it at ${headSha.slice(0, 12)}.`,
      ])
    }
    if (unreadable) {
      fail(
        `the enqueue of PR #${pr.number} failed AND the merge queue could not be read back:\n  ${sent.detail}\n\n` +
          `  It may or may not have been queued. Re-run \`npm run merge -- ${pr.number}\`: an already queued PR is reported, never enqueued twice.`,
      )
    }
    // Readable and not queued: the failure really stopped the enqueue.
    if (sent.rateLimited) {
      const next = nextRateWait(mergeRateTries)
      if (next.wait === null) {
        fail(
          (next.budget ? `enqueue: ${BUDGET_NOTE}; ` : `enqueue was still rate limited by GitHub (shared by every session) after ${mergeAttempts} attempts; `) +
            `PR #${pr.number} is not queued:\n  ${sent.detail}\n\n  This is a rate limit, not a logout. Nothing was enqueued — wait a few minutes and re-run \`npm run merge -- ${pr.number}\`.`,
        )
      }
      mergeRateTries++
      rateWaitSpent += next.wait
      io.warn(`  enqueue: GitHub rate limit (shared by every session), PR not queued — waiting ${next.wait / 1000}s, then re-checking the checks before trying again…`)
      await sleep(next.wait)
      return { recheck: true }
    }
    if (sent.transient) {
      const wait = TRANSIENT_BACKOFF_MS[mergeTransientTries++]
      if (wait === undefined) {
        fail(
          `enqueue kept failing with a transient GitHub error after ${mergeTransientTries} attempts; PR #${pr.number} is not queued:\n  ${sent.detail}\n\n` +
            `  Nothing was enqueued. Wait a minute and re-run.`,
        )
      }
      io.warn(`  enqueue: transient GitHub error, PR not queued — retrying in ${wait / 1000}s, after re-checking the checks and labels…`)
      await sleep(wait)
      return { recheck: true }
    }
    blocked([`GitHub's merge queue refused PR #${pr.number}:\n    ${sent.detail}`])
  }

  /**
   * `gh auth status` is the first call. During a rate limit it fails too, and
   * prints "The token in keyring is invalid" / "Failed to log in" — which looks
   * like a logout and is not one. `gh api rate_limit` does not count against the
   * limit, so ask it: if it answers, the token is fine.
   */
  async function checkAuth() {
    const args = ['auth', 'status']
    const res = gh(args, { allowFailure: true, retryRateLimit: false })
    if (res.ok) return
    const authText = (res.err || res.message || '').trim()
    // Not one of the shapes a rate limit produces: an ordinary failure, stated as such.
    if (!AUTH_STATUS_BLIP.test(authText)) fail(failureMessage(args, { ...res, rateLimited: false }, res.attempts))

    const probeArgs = ['api', 'rate_limit']
    let probe = gh(probeArgs, { allowFailure: true, retry: false })
    // The probe is free, but a secondary limit can still refuse it: one bounded
    // wait out of the shared budget, then a clear verdict — never an instant exit.
    if (!probe.ok && probe.rateLimited) {
      const next = nextRateWait(0)
      if (next.wait !== null) {
        rateWaitSpent += next.wait
        io.warn(`  GitHub rate limit (shared by every session) — the rate_limit probe was refused too; waiting ${next.wait / 1000}s…`)
        await sleep(next.wait)
        probe = gh(probeArgs, { allowFailure: true, retry: false })
      }
      if (!probe.ok && probe.rateLimited) {
        fail(
          `GitHub rate limit (shared by every session): rate limited — not a logout. Even \`gh api rate_limit\` was refused:\n  ${(probe.err || probe.message || '').trim()}\n\n` +
            '  Nothing was merged — wait a few minutes and re-run.',
        )
      }
    }
    if (!probe.ok) {
      const probeText = (probe.err || probe.message || '').trim()
      const rejected = /\bHTTP 401\b|bad credentials/i.test(probeText)
      fail(
        (rejected
          ? '`gh auth status` failed and GitHub rejected the credentials on the free rate_limit probe too — this IS an auth failure, not a rate limit. Run `gh auth login`.'
          : '`gh auth status` failed and the rate_limit probe could not tell why (it failed too) — this may be a logout or a network problem.') +
          `\n  gh auth status: ${authText}\n  gh api rate_limit: ${probeText}`,
      )
    }

    // Reset times (epoch ms) of every budget that is used up.
    const exhausted = []
    try {
      const resources = JSON.parse(probe.out).resources ?? {}
      for (const name of ['core', 'graphql']) {
        const r = resources[name]
        if (r && r.remaining === 0 && Number.isFinite(Number(r.reset))) exhausted.push(Number(r.reset) * 1000)
      }
    } catch {
      // an unreadable body says nothing about the budget; the probe answering at all proves the token
    }
    if (exhausted.length === 0) {
      io.warn('  gh auth status failed, but GitHub answers and the API budget is not exhausted — a blip, not a logout. Carrying on.')
      return
    }

    const resetMs = Math.max(...exhausted)
    const at = phtClockTime(resetMs)
    const waitMs = resetMs - clock.now()
    const marginMs = 2_000
    // Waits only when the reset is near AND the shared budget can pay for it.
    const budgetLeft = RATE_LIMIT_BUDGET_MS - rateWaitSpent
    if (waitMs > RATE_LIMIT_WAIT_MAX_MS || Math.max(0, waitMs) + marginMs > budgetLeft) {
      fail(
        `GitHub rate limit (shared by every session): rate limited until ${at} PHT — not a logout, ` +
          `the token is fine and \`gh auth status\` just fails while the limit lasts.\n\n` +
          '  Nothing was merged — wait for the reset and re-run.',
      )
    }
    const sleepMs = Math.max(0, waitMs) + marginMs
    rateWaitSpent += sleepMs
    io.warn(
      `  GitHub rate limit (shared by every session): rate limited until ${at} PHT — waiting ${Math.ceil(sleepMs / 1000)}s for the reset (not a logout)…`,
    )
    await sleep(sleepMs)
    const again = gh(args, { allowFailure: true, retryRateLimit: false })
    if (!again.ok) fail(failureMessage(args, { ...again, rateLimited: false }, again.attempts))
  }

  async function main(argv) {
    const { dryRun, noUpdate, expectHead, ignoreHold, reason, positional } = parseArgs(argv)
    // --ignore-hold skips ONLY the merge-hold check (checks, safety labels, head pins and freshness all still
    // apply). It is a deliberate override of other sessions' hold, so it must say why: the reason is posted
    // on the PR (the shared token hides who did it).
    if (ignoreHold && reason === null) {
      fail('--ignore-hold needs --reason "<why>": the reason is posted on the PR as a comment.')
    }
    if (reason !== null && !ignoreHold) fail('--reason only goes with --ignore-hold.')
    // `--max-updates=N` (N a positive integer) replaces MAX_BRANCH_UPDATES for this
    // run. Validated first, before any gh call (parseArgs only lets it through).
    let maxUpdates = MAX_BRANCH_UPDATES
    for (const a of argv.filter((x) => x.startsWith('--max-updates'))) {
      const m = /^--max-updates=(\d+)$/.exec(a)
      if (!m || Number(m[1]) < 1 || !Number.isSafeInteger(Number(m[1]))) {
        fail(`${a}: --max-updates needs a positive whole number, e.g. --max-updates=6`)
      }
      maxUpdates = Number(m[1])
    }
    // `--strict-fresh` turns off the skip of an update that main's newer commits cannot
    // have made necessary (staleChecksStillStand): every stale check updates the branch.
    const strictFresh = argv.includes('--strict-fresh')
    for (const a of argv.filter((x) => x.startsWith('--strict-fresh') && x !== '--strict-fresh')) {
      fail(`${a}: --strict-fresh takes no value`)
    }
    if (positional.length > 1) fail('expected at most one PR number')

    await checkAuth()

    // Resolve the PR: explicit number, else whatever PR the current branch has.
    const selector = positional[0] ? [positional[0]] : []
    const viewFields =
      'number,title,state,isDraft,mergeable,mergeStateStatus,baseRefName,headRefName,headRefOid,labels'
    const view = gh(['pr', 'view', ...selector, '--json', viewFields], { allowFailure: true })
    if (!view.ok && view.rateLimited) {
      fail(
        `could not look up the PR: GitHub kept rate limiting us (shared by every session) after ${view.attempts} attempts:\n  ` +
          `${(view.err || '').trim()}\n\n  This is a rate limit, not a logout. Nothing was merged — wait a few minutes and re-run.`,
      )
    }
    if (!view.ok && view.transient) {
      fail(
        `could not look up the PR: GitHub kept failing with a transient error after ${view.attempts} attempts:\n  ` +
          `${(view.err || '').trim()}\n\n  Nothing was merged. Wait a minute and re-run.`,
      )
    }
    if (!view.ok) {
      fail(
        positional[0]
          ? `no PR #${positional[0]} in this repo.`
          : 'no PR found for the current branch — pass a PR number explicitly.',
      )
    }
    const pr = JSON.parse(view.out)
    const prLabels = labelNames(pr.labels)
    if (prLabels === null) {
      fail(
        `could not read PR #${pr.number}'s labels (gh returned ${JSON.stringify(pr.labels)}). The pipeline's ` +
          `\`awaiting-review\` / \`pipeline-blocked\` / \`needs-human\` labels decide whether it may merge, so an unreadable ` +
          `list is not treated as an empty one. Nothing was merged — re-run.`,
      )
    }
    // Merge queue mode: read ONCE per run, from GitHub (never a config flag), before anything else is judged. An unreadable answer
    // refuses: it is never read as "no queue", which would send a direct merge at a base that requires the queue.
    const queue = readQueueState(pr.number)
    if (queue === null) {
      blocked([
        `could not read whether PR #${pr.number}'s base requires a merge queue (GraphQL). Nothing was merged or enqueued — re-run in a minute.`,
      ])
    }
    const queueMode = queue.enabled
    if (queueMode) {
      const pinned = !expectHead || queue.head === expectHead
      if (queue.state === 'MERGED' && pinned) {
        io.log(`\nMERGED  PR #${pr.number} is already merged (head ${queue.head}).\n`)
        return
      }
      if (queue.state === 'OPEN' && queue.inQueue && pinned) {
        io.log(`\nQUEUED (already)  PR #${pr.number} head ${queue.head} position ${queue.position ?? '?'} — nothing enqueued twice.\n`)
        return
      }
      if (queue.state === 'OPEN' && queue.inQueue) {
        // Queued, but not at the head that was approved (a push into a queued branch is refused by GitHub, so this should not happen):
        // enqueueing again would be refused anyway; say what the queue holds instead of judging checks for a different commit.
        blocked([
          `PR #${pr.number} is in the merge queue at ${queue.head.slice(0, 12)}, not the ${expectHead.slice(0, 12)} that --expect-head pinned. Review the queue entry.`,
        ])
      }
      io.log('\nMERGE QUEUE ON  the queue tests the merge itself: stale checks are not a block, merge-holds are not used, the branch is never updated.')
    }
    // `gh pr view` lists at most 100 files, which would hide a migration at file 101+ from the
    // obliged-check derivation: read the complete list, bound to the head the view returned. The
    // view itself is the "head read before". A push in between is followed (a few times): the
    // head the list belongs to is the one carried on to the loop below.
    let prFilesHead = pr.headRefOid
    let changedFiles = null
    let changedAdded = null
    for (let attempt = 0; attempt < MAX_HEAD_WAITS && !changedFiles; attempt++) {
      const read = readPrFilesBound(pr.number, prFilesHead, { headKnown: attempt === 0 })
      if ('files' in read) {
        changedFiles = read.files
        changedAdded = read.added
      } else if ('movedTo' in read) {
        prFilesHead = read.movedTo
      } else {
        fail(
          `could not read the files PR #${pr.number} changes (GET pulls/${pr.number}/files failed, or the head could not be read).` +
            '\n  Nothing was merged — re-run in a minute.',
        )
      }
    }
    if (!changedFiles) {
      blocked([
        `the PR head kept moving while its changed files were read (now ${prFilesHead.slice(0, 8)}).`,
        `Re-run \`npm run merge -- ${pr.number}\` once the pushes settle.`,
      ])
    }

    io.log(`\nPR #${pr.number} — ${pr.title}`)
    io.log(`  ${pr.headRefName} → ${pr.baseRefName} · ${changedFiles.length} file(s) changed`)
    if (expectHead) io.log(`  head pinned by --expect-head ${expectHead}`)

    const reasons = []
    if (pr.state !== 'OPEN') reasons.push(`PR is ${pr.state}, not OPEN.`)
    if (pr.mergeable === 'CONFLICTING') reasons.push('PR has merge conflicts with its base branch.')
    // The head the caller reviewed must be the head that is here. Refused BEFORE
    // anything is marked ready or waited on: a pinned head that already moved
    // means the verdict the caller holds describes a commit that is gone.
    if (expectHead && String(pr.headRefOid).toLowerCase() !== expectHead) {
      reasons.push(
        `--expect-head ${expectHead} does not match the PR's head ${String(pr.headRefOid).slice(0, 12)} — it ` +
          `was pushed to after you reviewed it. Review the new head and re-run with its sha.`,
      )
    }
    reasons.push(...labelProblems(prLabels, pr.number, String(pr.headRefOid).toLowerCase()))
    if (pr.baseRefName !== 'main') {
      io.log(`  NOTE: base is '${pr.baseRefName}', not 'main'.`)
    }
    if (reasons.length) blocked(reasons)

    let reviewCheck = decideReviewCheck(pr.baseRefName)
    let expected = expectedFor(changedFiles, { reviewCheck })

    // A draft used to be a hard block here. Since 2026-09-07 the heavy workflows
    // (checks.yml, tap-target-smoke-auto.yml, and since 2026-09-15
    // migration-replay.yml) SKIP drafts and fire on `ready_for_review`
    // (claude-code-review.yml is label-only now), so the cheap way to iterate on a PR is to keep
    // it a draft until it is done — which makes "merge" the natural moment to
    // mark it ready. Do that here, then wait for the checks that event starts.
    // --dry-run stays read-only: it reports what would happen and stops, since
    // the obliged checks have not run yet and cannot be judged.
    //
    // A draft that is BEHIND main is brought up to date FIRST (added 2026-10-09).
    // Marking it ready first ran the full checks on the stale head, the loop below then
    // found them stale and updated the branch, and the update started a second full
    // run — about 633 billed minutes a month spent on runs nobody could use. Updating
    // while it is still a draft costs nothing (the heavy workflows skip drafts), and
    // the one run that follows `ready_for_review` is on the head that gets merged.
    //   behind = GitHub says BEHIND, or the compare API says the head lacks the base
    //            tip. Unreadable is NOT behind: today's behaviour, and the loop's
    //            freshness check below stays the safety net.
    //   never update when the update is not ours to make: --no-update, --expect-head
    //            (the pin IS the head), or a FINAL-HEAD approval — ANY approval label
    //            (APPROVAL_LABELS: `human-approved`, `test-change-approved`), with or
    //            without `needs-human`, is a receipt for this exact sha: pipeline-guards
    //            removes it on a head that has no receipt and the Hard-stop scan /
    //            Test integrity status goes red, so a new head would void it.
    //   the update counts toward --max-updates, and the checks wait that follows the
    //   ready is the same one the loop uses: the update's `synchronize` event ran
    //   while the PR was still a draft, so the new head's only runs are draft-era
    //   'skipping' ones until the ready_for_review runs exist.
    let headSha = pr.headRefOid
    let updatesDone = 0
    if (pr.isDraft) {
      const behind =
        !queueMode &&
        (pr.mergeStateStatus === 'BEHIND' ||
          readHeadContainsBase(readBaseTip(pr.baseRefName), pr.headRefOid) === false)
      const lowerLabels = prLabels.map((n) => String(n).toLowerCase())
      const approvalLabel = APPROVAL_LABELS.find((l) => lowerLabels.includes(l)) ?? null
      const noUpdateWhy = noUpdate
        ? '--no-update'
        : expectHead
          ? '--expect-head pins the head'
          : approvalLabel
            ? `the ${approvalLabel} approval is recorded for this exact head and an update would void it`
            : null
      if (dryRun) {
        io.log(
          '\n--dry-run: PR is a draft. A real run would ' +
            (behind && !noUpdateWhy ? 'bring the branch up to date with main first, then ' : '') +
            'mark it ready for review, which triggers the draft-skipped checks, then wait for them. ' +
            'Not judging checks that have not run.\n',
        )
        return
      }
      if (behind && noUpdateWhy) {
        io.log(
          `\nNOTE  the draft is behind ${pr.baseRefName} but its branch is not updated before it is marked ready (${noUpdateWhy}) — ` +
            `its checks may be judged stale below.`,
        )
      }
      if (behind && !noUpdateWhy) {
        io.log(`\nPR is a draft and behind ${pr.baseRefName} — bringing it up to date first, so its checks run once, on the head that merges…`)
        headSha = await updateBranch(pr.number, headSha)
        updatesDone++
        io.log(
          `  new head ${headSha.slice(0, 8)} — your local ${pr.headRefName} is now behind; ` +
            `\`git pull\` in its worktree before pushing again.`,
        )
      }
      io.log('\nPR is a draft — marking it ready for review so the checks run…')
      gh(['pr', 'ready', String(pr.number)])
      await waitForFreshChecks(pr.number, expected)
    }

    let mergeResult = null
    // The PR carried merge-hold at the last look before merging (so a successful merge takes it off).
    let heldAtMerge = false
    let ignoreNoted = false
    // The changed-file list the carve-out judges, and the head it was read for.
    let prFiles = changedFiles
    let prAdded = changedAdded
    let waitsDone = 0
    for (;;) {
      const { checks, headSha: judgedHead } = await waitForChecks(pr.number)

      // --expect-head: the checks must be for the head the caller pinned. A push
      // that landed while we waited makes these checks about a commit nobody
      // reviewed; refuse rather than loop (the re-read below is for the unpinned
      // case, where following the head is the point).
      if (expectHead && judgedHead.toLowerCase() !== expectHead) {
        blocked([
          `the PR head moved to ${judgedHead.slice(0, 12)} while its checks were being read, but --expect-head ` +
            `pinned ${expectHead}. Review the new head and re-run with its sha.`,
        ])
      }

      // The checks above belong to judgedHead. If a push moved the head while we
      // read them, they say nothing about the new one: re-read (bounded by the
      // same budget as an 'unbound' verdict) rather than pair one head's checks
      // with another head's freshness.
      const nowHead = readHeadSha(pr.number)
      if (nowHead && nowHead !== judgedHead) {
        headSha = nowHead
        io.log(
          `\nHEAD MOVED  checks were read for ${judgedHead.slice(0, 8)}, the PR is now at ${nowHead.slice(0, 8)}.`,
        )
        if (expectHead && nowHead.toLowerCase() !== expectHead) {
          blocked([
            `the PR head moved to ${nowHead.slice(0, 12)} after its checks were read, but --expect-head pinned ` +
              `${expectHead}. Review the new head and re-run with its sha.`,
          ])
        }
        if (waitsDone >= MAX_HEAD_WAITS) {
          blocked([
            `the PR head kept moving while its checks were read (${waitsDone} re-reads, now ${nowHead.slice(0, 8)}).`,
            'Re-run once the pushes settle.',
          ])
        }
        waitsDone++
        await sleep(pollIntervalMs(clock.now() - startedAt))
        continue
      }

      // The file list (and so the obliged checks and the carve-out) belongs to one head. A push
      // while we waited, or our own branch update, gives a new one: read its files, and judge by
      // those. A list we cannot tie to this head is a PR that changed under us — refuse, never guess.
      if (judgedHead !== prFilesHead) {
        const reread = readPrFilesAt(pr.number, judgedHead)
        const files = reread?.files
        if (!files) {
          blocked([
            `the PR changed while the gate waited, and its changed files could not be read for head ${judgedHead.slice(0, 8)}.`,
            `Re-run \`npm run merge -- ${pr.number}\` once the pushes settle.`,
          ])
        }
        const before = expected.map((e) => e.name).join(', ')
        prFiles = files
        prAdded = reread.added
        prFilesHead = judgedHead
        // GitHub lists at most PR_FILES_CAP files: a list that long may be cut short, so it can only
        // ADD obligations, never drop one the PR already owed.
        const fromFiles = expectedFor(files, { reviewCheck })
        expected =
          files.length >= PR_FILES_CAP
            ? [...expected, ...fromFiles.filter((e) => !expected.some((o) => o.name === e.name))]
            : fromFiles
        if (expected.map((e) => e.name).join(', ') !== before) {
          io.log(`\nPR FILES CHANGED  head ${judgedHead.slice(0, 8)} now obliges: ${expected.map((e) => e.name).join(', ') || 'none'}.`)
        }
      }

      // main may have turned the review check on (or off) while the gate waited: judge by the policy now in force.
      const reviewNow = decideReviewCheck(pr.baseRefName)
      if (reviewNow !== reviewCheck) {
        reviewCheck = reviewNow
        const fromPolicy = expectedFor(prFiles, { reviewCheck })
        expected =
          prFiles.length >= PR_FILES_CAP
            ? [...fromPolicy, ...expected.filter((e) => e.when !== 'review-check' && !fromPolicy.some((o) => o.name === e.name))]
            : fromPolicy
        io.log(`\nREVIEW POLICY CHANGED  Cross-model review is now ${reviewCheck ? 'owed' : 'not owed'}.`)
      }

      // Report every check that ran, then judge.
      printChecks(checks)

      // Red checks + the part branch protection alone would not have given us:
      // a guard that owed a verdict and never reported. Shared with the post-merge
      // audit so the two can never disagree about what "green" meant.
      reasons.push(...verdictFor(expected, checks))

      // Red advisory checks are excluded from the verdict above but printed here:
      // not blocking is not the same as not worth knowing.
      for (const a of advisoryFailures(checks)) {
        io.log(
          `\nADVISORY  "${a.name}" ${a.bucket === 'cancel' ? 'was cancelled' : 'failed'} ` +
            `— not blocking this merge.\n  ${a.why}` +
            (a.link ? `\n  ${a.link}` : ''),
        )
      }

      reportFlakyTests(checks)

      if (expected.length) {
        io.log(`\nRequired for these changes: ${expected.map((e) => e.name).join(', ')}`)
      } else {
        io.log('\nRequired for these changes: none (no guarded paths touched).')
      }

      if (reasons.length) blocked(reasons)

      // Green — but green against WHICH main? See scripts/lib/merge-freshness.mjs.
      // Judge the head as it is NOW: a push that landed while we waited moves it.
      headSha = judgedHead
      const fresh = assessFreshness(pr, headSha, expected, checks, { queueMode })
      // main moved, but nothing it changed can alter the stale checks' results:
      // judged exactly as a fresh verdict would be (checks, PR state and the rate-
      // limited-merge re-judge are untouched), minus the pointless update round.
      let standing = false
      let disjointAccepted = false
      if (!strictFresh && fresh.verdict === 'stale') {
        standing = staleChecksStillStand(fresh, prFiles, pr.baseRefName)
        // Where this run may not update the branch the only other outcome is a refusal, so ask the disjoint rule
        // (merge.behind_base) first; where it may update, today's update-and-recheck path is kept.
        if (!standing && (noUpdate || expectHead)) standing = disjointAccepted = behindDisjointStands(fresh, prFiles, prAdded, pr)
      }
      const step = standing ? 'merge' : nextFreshnessStep({
        verdict: fresh.verdict,
        updatesDone,
        maxUpdates,
        // --expect-head pins the head, and bringing the branch up to date IS a new
        // head — so a pinned run never updates the branch, whatever else it was
        // told (the pipeline passes --no-update anyway; this keeps the pin honest
        // when someone forgets).
        mayUpdate: !noUpdate && !dryRun && !expectHead,
        waitsDone,
        maxWaits: MAX_HEAD_WAITS,
      })
      if (step === 'merge') {
        if (queueMode) {
          io.log(`\nAll required guards green; ${fresh.why}.`)
        } else if (disjointAccepted) {
          io.log('\nAll required guards green; main\'s newer commits are disjoint from this PR (merge.behind_base: disjoint).')
        } else if (standing) {
          io.log(`\nmain moved since these checks ran (${fresh.why}), but nothing it changed can alter their results — no branch update needed.`)
          io.log('\nAll required guards green; main\'s newer commits cannot change their results.')
        } else {
          io.log(`\nUp to date: ${fresh.why}.`)
          io.log('\nAll required guards green, against current main.')
        }
        // Merge holds: after the checks and freshness are judged. A hold is the other sessions' request to
        // wait, so it never hides a red check; it only decides who merges first.
        if (queueMode) {
          io.log('\nMerge queue on: merge-holds are not used.')
        } else if (ignoreHold) {
          io.log(`\n--ignore-hold: merge-hold NOT checked — reason: ${reason}`)
        } else {
          const holds = holdProblems(pr.number)
          if (holds.length) blocked(holds)
          io.log('\nNo other PR holds the merge queue.')
        }
        if (dryRun) {
          if (queueMode) io.log(`QUEUE MODE: would enqueue ${headSha}\n--dry-run: nothing enqueued.\n`)
          else io.log('--dry-run: not merging.\n')
          return
        }
        // Re-read the PR's head and labels IMMEDIATELY before merging. The labels were
        // read at the very start, and the loop above can take half an hour (E2E): a
        // `needs-human` or `awaiting-review` added while we waited for checks must
        // still stop the merge, and so must a push when the head is pinned. The head
        // is otherwise only pinned server-side by --match-head-commit, which says
        // "refused" but not why; with --expect-head say it here, before the call.
        // An unreadable answer is not "no labels": nothing is merged on a guess.
        const lastLook = ghJson(['pr', 'view', String(pr.number), '--json', 'headRefOid,labels'])
        const lastLabels = labelNames(lastLook?.labels)
        if (!lastLook || typeof lastLook.headRefOid !== 'string' || lastLabels === null) {
          fail(
            `could not re-read PR #${pr.number}'s head and labels just before merging. Nothing was merged — ` +
              `GitHub looks unreachable or degraded; wait a minute and re-run.`,
          )
        }
        const lastReasons = [...labelProblems(lastLabels, pr.number, lastLook.headRefOid.toLowerCase())]
        if (expectHead && (lastLook.headRefOid !== headSha || lastLook.headRefOid.toLowerCase() !== expectHead)) {
          lastReasons.push(
            `the PR head is now ${lastLook.headRefOid.slice(0, 12)}, not the ${headSha.slice(0, 12)} whose checks were ` +
              `judged (--expect-head ${expectHead}). It was pushed to after the verdict — review the new head and re-run.`,
          )
        }
        // A hold placed while the checks were running (or during the reads above) still stops the merge.
        // A hold placed after THIS read does not: the lock is cooperative, not exclusion (merge-hold.mjs).
        if (!ignoreHold && !queueMode) lastReasons.push(...holdProblems(pr.number))
        if (lastReasons.length) blocked(lastReasons)
        heldAtMerge = lastLabels.some((n) => n.toLowerCase() === HOLD_LABEL)
        if (ignoreHold && !ignoreNoted && !queueMode) {
          ignoreNoted = true
          const c = holdOps.comment(pr.number, `merge-hold ignored: \`npm run merge\` was run with --ignore-hold on this PR. Reason: ${reason}`)
          if (c.ok) io.log('  left a comment on the PR with the --ignore-hold reason.')
          else io.warn(`\nWARNING  ${c.message}`)
        }

        if (queueMode) {
          const queued = await attemptEnqueue(pr, queue, headSha)
          if (queued.recheck) continue
          if (queued.merged) io.log(`\nMERGED  PR #${pr.number} is already merged.\n`)
          else io.log(`\nQUEUED #${pr.number} head ${headSha} position ${queued.position ?? '?'}\nGitHub's merge queue merges it once its group checks pass; the branch is removed on merge.\n`)
          return
        }
        const attempt = await attemptMerge(pr, headSha)
        // A rate-limited merge waited (minutes), a transient one backed off (seconds),
        // before coming back here: main may have moved or a blocking label landed —
        // --match-head-commit pins only the head. Judge the checks and freshness again, exactly
        // as for the first attempt — a stale verdict takes the stale path
        // (update / wait / block), never a merge on an untested base.
        if (attempt.recheck) continue
        mergeResult = attempt
        break
      }
      const label = { stale: 'STALE', unbound: 'NOT THIS HEAD' }[fresh.verdict] ?? 'UNVERIFIED'
      io.log(`\n${label}  ${fresh.why}.`)
      if (step === 'wait') {
        waitsDone++
        io.log(`Waiting for head ${headSha.slice(0, 8)}'s own runs…`)
        await sleep(pollIntervalMs(clock.now() - startedAt))
        await waitForFreshChecks(pr.number, expected)
        continue
      }
      if (step === 'block' && fresh.verdict === 'unbound') {
        blocked([
          `the green checks do not belong to the PR's current head (${fresh.why}).`,
          `Re-run once head ${headSha.slice(0, 8)}'s own runs have reported.`,
        ])
      }
      if (step === 'block') {
        // A stale PR waiting behind another PR's hold must say so, and a dry run reports the same verdict.
        // (--no-update / --expect-head take their place in the queue; --dry-run only reports it.)
        const queueReasons =
          fresh.verdict !== 'stale'
            ? []
            : noUpdate || expectHead
              ? queueAfterStale(pr.number, { dryRun, ignoreHold })
              : dryRun && !ignoreHold
                ? queuedBehindLines(pr.number)
                : []
        const staleReasons = [
          fresh.verdict === 'stale'
            ? `the green checks ran against an older main (${fresh.why}), so they do not ` +
              `cover what would land now.`
            : `could not confirm the green checks ran against main's current tip (${fresh.why}).`,
          dryRun
            ? queueReasons.length
              ? 'A real run would NOT update the branch while another PR holds the merge queue.'
              : 'A real run would bring the branch up to date with main and wait for the new checks.'
            : noUpdate || expectHead
              ? `Update the branch (\`gh pr update-branch ${pr.number}\`), review the new head and re-run${
                  expectHead ? ' with its sha (--expect-head pins the head, so the gate never updates the branch itself)' : ', or drop --no-update'
                }.`
              : `main moved again after ${updatesDone} branch update(s) (the budget is ${maxUpdates}; ` +
                `raise it for one run with --max-updates=N) — re-run once it settles.`,
          ...(rateBudgetOutlasted ? [`${BUDGET_NOTE}.`] : []),
        ]
        staleReasons.push(...queueReasons)
        blocked(staleReasons)
      }

      // Read the merge-hold BEFORE touching the branch: updating a stale PR that sits behind another PR's
      // active hold starts a ~25 min CI round that is wasted when that PR merges first (main moves, this
      // branch is stale again), and moves the head under any reviewer. Refuse with the queued-behind
      // wording instead; --ignore-hold is the deliberate override. Checked before the settle sleep (no
      // point sleeping for an update we will refuse) AND again after it, immediately before updateBranch:
      // another PR can take the hold during the 2-6 min wait.
      const refuseIfHeld = () => {
        if (ignoreHold) return
        const read = holdOps.readHolds()
        if (!read.ok) blocked([holdUnreadableReason(read.why)])
        const now = clock.now()
        if (holdBlockers({ prNumber: pr.number, holds: read.holds, now }).length) {
          blocked([
            `the branch is behind ${pr.baseRefName} (${fresh.why}) and needs an update, but another PR holds the merge queue — ` +
              `updating now would spend a CI round that is lost when it merges first.`,
            ...queueAfterStale(pr.number, { dryRun: false, ignoreHold: false }),
          ])
        }
      }
      refuseIfHeld()

      // Not the first update: main moved again while our last one was testing.
      // See UPDATE_SETTLE_MS — wait for the burst of parallel merges to pass.
      // Every update comes through this one site — including the one a rate-limited
      // merge's re-judge (attempt.recheck → continue) finds it needs — so the count
      // and the settle delay apply to those too.
      if (updatesDone >= 1) {
        const settleMs = UPDATE_SETTLE_MS * updatesDone
        io.log(
          `\nmain is busy — waiting ${settleMs / 60_000} min for it to settle before updating again…`,
        )
        await sleep(settleMs)
        // A push in that window moves the head; updating the OLD head's judgement
        // would be read back as "the update landed". Re-judge the new head instead.
        const afterSettle = readHeadSha(pr.number)
        if (afterSettle && afterSettle !== headSha) {
          io.log(`HEAD MOVED  the PR is now at ${afterSettle.slice(0, 8)} — re-judging it.`)
          continue
        }
        refuseIfHeld()
      }
      io.log(`Bringing the branch up to date with ${pr.baseRefName} and re-running its checks…`)
      headSha = await updateBranch(pr.number, headSha)
      updatesDone++
      io.log(
        `  new head ${headSha.slice(0, 8)} — your local ${pr.headRefName} is now behind; ` +
          `\`git pull\` in its worktree before pushing again.`,
      )
      await waitForFreshChecks(pr.number, expected)
    }

    const { merge, after } = mergeResult
    const outcome = classifyMergeOutcome({
      mergeOk: merge.ok,
      mergeDetail: (merge.err || merge.out || '').trim(),
      prState: after.state,
      mergeCommit: after.oid,
    })

    if (outcome.verdict === 'refused') {
      fail(`merge refused by GitHub:\n  ${(merge.err || merge.out).trim()}`)
    }
    if (outcome.verdict === 'unknown') {
      fail(
        `\`gh pr merge\` failed AND the PR state could not be read back:\n` +
          `  ${(merge.err || merge.out).trim()}\n\n` +
          `  The merge may or may not have landed — do NOT just re-run this.\n` +
          `  Check first:  gh pr view ${pr.number} --json state,mergeCommit`,
      )
    }

    io.log(
      merge.ok
        ? merge.out.trim() || `Merged PR #${pr.number}.`
        : `Merged PR #${pr.number}${outcome.mergeCommit ? ` → ${outcome.mergeCommit}` : ''}.`,
    )
    if (outcome.cleanupWarning) {
      io.warn(
        `\nWARNING  the merge landed, but \`gh pr merge\` reported an error:\n` +
          `  ${outcome.cleanupWarning}\n\n` +
          `  Nothing to retry — the PR is merged.`,
      )
    }
    if (heldAtMerge) {
      const rel = holdOps.release(pr.number)
      if (!rel.ok) io.warn(`\nWARNING  ${rel.message}`)
    }
    const branchWarning = cleanUpRemoteBranch(pr.headRefName)
    if (branchWarning) io.warn(`\nWARNING  ${branchWarning}`)
    io.log(`Local branch '${pr.headRefName}' and its worktree are untouched — remove them once you are done with them.`)
    io.log('')
  }

  return { main }
}
