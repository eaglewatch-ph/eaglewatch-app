import {
  FAILING_BUCKETS,
  latestRawStatusPerContext,
  selectLatestRunPerCheck,
  selectLatestStatusPerContext,
  guardedStatusContexts,
  partitionStatuses,
  ignoredStatusWarning,
  TRUSTED_STATUS_CREATOR,
} from './expected-checks.mjs'
import {
  GUARD_CONTEXT_CHECKS,
  GUARD_WORKFLOW_PATH,
  checkGuardVerdict,
  checkRunProvenance,
  parseRunUrl,
  withinRunWindow,
} from '../pipeline/lib/guard-provenance.mjs'
import { receiptContext, receiptDescription } from '../pipeline/ci-guards-run.mjs'

// What an unreadable `gh pr checks` actually means.
//
// scripts/audit-merged-pr.mjs asks GitHub which checks reported on a merged PR
// and, when an obliged guard is missing, files an issue accusing the merge of
// going around the gate. That accusation is only as good as the read.
//
// `gh pr checks` has three outcomes that are easy to conflate:
//
//   1. It answers. Note it exits NON-ZERO while doing so — 1 when a check
//      failed, 8 when one is still pending — and prints valid JSON both times.
//      The exit code is not the verdict here; the buckets are.
//   2. It answers "there are none": no stdout at all, and `no checks reported`
//      on stderr. That is a real fact about the PR.
//   3. It could not answer: network, rate limit, auth, a truncated body. Also
//      no stdout — which is what makes it look exactly like (2).
//
// The audit used to collapse 2 and 3 into `checks = []`, and an empty checks
// list makes verdictFor() report every obliged guard as "never reported". So a
// rate limit during the audit did not produce a failed audit; it produced a
// clean merge being publicly accused of bypassing CI, with the repo owner
// @-mentioned. Measured on a migration+app PR, one failed read fabricates three
// accusations: Static guards, Typecheck + Vitest, Replay from zero.
//
// Same shape as scripts/lib/merge-outcome.mjs: a tool failure is not a fact
// about the remote resource, and the fix is to stop inferring one. Here we
// cannot re-read our way to certainty the way merge-outcome can, so the third
// case gets its own verdict and the caller declines to judge.

/**
 * @typedef {object} ChecksRead
 * @property {'read'|'none'|'unreadable'} verdict
 * @property {Array<object>} checks  parsed rows; [] unless verdict is 'read'
 * @property {string} detail         why it was unreadable, '' otherwise
 */

/**
 * Classify one `gh pr checks --json ...` invocation. Pure — the caller does the
 * I/O and decides what an 'unreadable' answer is worth.
 *
 * @param {object} args
 * @param {boolean} args.ok   did `gh` exit zero (NOT whether it answered)
 * @param {string} args.out   stdout
 * @param {string} args.err   stderr
 * @returns {ChecksRead}
 */
export function classifyChecksRead({ ok, out = '', err = '' }) {
  const text = String(out).trim()

  // (1) Anything parseable is an answer, whatever the exit code said.
  if (text) {
    try {
      const parsed = JSON.parse(text)
      if (Array.isArray(parsed)) return { verdict: 'read', checks: parsed, detail: '' }
      return { verdict: 'unreadable', checks: [], detail: `expected a JSON array, got ${typeof parsed}` }
    } catch {
      return {
        verdict: 'unreadable',
        checks: [],
        detail: `could not parse \`gh pr checks\` output: ${text.slice(0, 200)}`,
      }
    }
  }

  // (2) No stdout, and gh said why: the PR genuinely has no checks. This is the
  // one no-output case that is a fact rather than a gap, and it is a fact that
  // MATTERS — a guarded PR with zero checks is a real bypass.
  if (/no checks reported/i.test(String(err))) {
    return { verdict: 'none', checks: [], detail: '' }
  }

  // (3) No stdout and no explanation. Do not guess. Reporting this as 'none'
  // is exactly the bug above; reporting it as a clean audit hides real bypasses,
  // so it is the caller's call, made knowingly.
  return {
    verdict: 'unreadable',
    checks: [],
    detail: String(err).trim() || `\`gh pr checks\` exited ${ok ? '0' : 'non-zero'} with no output`,
  }
}

// ── Reading check RUNS for the head SHA ─────────────────────────────────────
// The merge gate and the post-merge audit no longer ask `gh pr checks`, whose
// name-dedupe picks arbitrarily on a startedAt tie (the #1247 incident — see
// selectLatestRunPerCheck in expected-checks.mjs). They read every run for the
// head SHA and pick themselves. One API call, so the three-way verdict above
// shrinks: a non-zero exit is always "could not answer" (there is no gh
// exit-code-means-verdict quirk on `gh api`), and an empty list is a real "none".

/** argv for the NDJSON of every check run on `headSha`, one compact JSON object per line. */
export function checkRunsArgs(headSha) {
  return [
    'api',
    '--paginate',
    `repos/{owner}/{repo}/commits/${headSha}/check-runs?per_page=100&filter=all`,
    '--jq',
    '.check_runs[] | tojson',
  ]
}

/**
 * Classify one `gh api ... check-runs` invocation (see checkRunsArgs). Pure.
 * @returns {ChecksRead}
 */
export function classifyCheckRunsRead({ ok, out = '', err = '' }, headSha) {
  if (!ok) {
    return {
      verdict: 'unreadable',
      checks: [],
      detail: String(err).trim() || 'gh api exited non-zero with no message',
    }
  }
  const parsed = parseNdjson(out, 'name', 'check-run')
  if (parsed.detail) return { verdict: 'unreadable', checks: [], detail: parsed.detail }
  const checks = selectLatestRunPerCheck(parsed.rows, headSha)
  return { verdict: checks.length ? 'read' : 'none', checks, detail: '' }
}

// A row we cannot name is a read we cannot trust: dropping it would let a red
// check vanish, so — like an unparseable line — it makes the whole read unreadable.
function parseNdjson(out, nameField, what) {
  const rows = []
  for (const line of String(out).split('\n')) {
    const text = line.trim()
    if (!text) continue
    let row
    try {
      row = JSON.parse(text)
    } catch {
      return { rows: [], detail: `could not parse a ${what} line: ${text.slice(0, 200)}` }
    }
    if (!row || typeof row[nameField] !== 'string') {
      return { rows: [], detail: `a ${what} row has no string \`${nameField}\`: ${text.slice(0, 200)}` }
    }
    rows.push(row)
  }
  return { rows, detail: '' }
}

/** argv for the NDJSON of the commit statuses on `headSha` (newest first, full history). */
export function statusesArgs(headSha) {
  return ['api', '--paginate', `repos/{owner}/{repo}/commits/${headSha}/statuses?per_page=100`, '--jq', '.[] | tojson']
}

/**
 * Classify one `gh api ... statuses` invocation.
 *
 * `guarded` (context -> workflow path) names the pipeline-verdict contexts, which
 * only count when the Actions bot posted them (partitionStatuses) AND, when a
 * `verify(status, workflowPath)` is supplied, its run's provenance checks out
 * ({ ok, why }). Everything dropped comes back as a `warnings` line — an
 * ignored status is reported, never silently swallowed. See "Whose word counts" in
 * expected-checks.mjs. Without `verify` this is the creator check only; readHeadChecks
 * always supplies one.
 * @returns {ChecksRead & { warnings: string[] }}
 */
export function classifyStatusesRead({ ok, out = '', err = '' }, { guarded = guardedStatusContexts(), verify = null } = {}) {
  if (!ok) {
    return { verdict: 'unreadable', checks: [], detail: String(err).trim() || 'gh api exited non-zero with no message', warnings: [] }
  }
  const parsed = parseNdjson(out, 'context', 'commit-status')
  if (parsed.detail) return { verdict: 'unreadable', checks: [], detail: parsed.detail, warnings: [] }
  const { trusted, ignored } = partitionStatuses(parsed.rows, guarded)
  const warnings = [...new Set(ignored.map(ignoredStatusWarning))]
  // Judge the LATEST trusted status per guarded context, and only that one. When it
  // fails, the context is dropped whole — never "fall back to the newest one that
  // verifies": a rerun's newer failure/pending must not be hidden behind an older success.
  const dropped = new Set()
  if (verify) {
    for (const [context, latest] of latestRawStatusPerContext(trusted, guarded)) {
      if (!guarded.has(context)) continue
      const v = verify(latest, guarded.get(context))
      if (!v.ok) {
        dropped.add(context)
        warnings.push(`ignored the "${context}" status (${latest.state}), and so every older one: ${v.why}`)
      }
    }
  }
  const kept = trusted.filter((x) => !dropped.has(x.context))
  const checks = selectLatestStatusPerContext(kept, guarded)
  return { verdict: checks.length ? 'read' : 'none', checks, detail: '', warnings: [...new Set(warnings)] }
}

// ── Provenance: ONE implementation, the vendored scripts/pipeline/lib/guard-provenance.mjs ──
// The rules (workflow path, pull_request_target, attempt 1, source commit on the default
// branch, the PR + head + base binding, the run window, the verdict ARTIFACT) live there and
// nowhere else; this file only adapts `gh` to its `read(apiPath, jq)` and keeps EW's
// fail-closed reporting. See "Whose word counts" in expected-checks.mjs.

/** `read(apiPath, jq)` for the vendored module: stdout text of `gh api <path> --jq <jq>`; THROWS on any failure. */
function ghReader(runGh) {
  return (apiPath, jq) => {
    const res = runGh(['api', apiPath, '--jq', jq])
    if (!res.ok) throw new Error(String(res.err ?? '').trim() || 'gh api failed')
    return String(res.out ?? '')
  }
}

// What the shared (cross-poll) cache may hold: only IMMUTABLE facts. `compare:<sha>` with a
// positive answer (a workflow source commit that is main, or an ancestor of it, stays so) and
// `repo` (this repository's owner/name). Everything else the vendored module reads — the run
// (updated_at advances, run_attempt changes on a re-run under the same id), the artifact list
// (a run in progress has none YET), the default branch — is MUTABLE and lives only in a
// per-verifier map, so it is re-read on every poll. A negative compare is never kept either: a
// branch can later be merged into main.
const isImmutableFact = (key, value) => key === 'repo' || (key.startsWith('compare:') && (value === 'identical' || value === 'ahead'))

function repoNameOf(runGh, call, shared) {
  if (!call.has('repo')) {
    const res = runGh(['api', 'repos/{owner}/{repo}', '--jq', '.full_name'])
    const name = res.ok ? String(res.out ?? '').trim() : ''
    if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(name)) {
      return { err: `could not read the repository name (${String(res.err ?? '').trim() || 'no answer'})` }
    }
    call.set('repo', name)
    shared.set('repo', name)
  }
  return { repo: call.get('repo') }
}

function newCallCache(shared) {
  const call = new Map()
  for (const [k, v] of shared) if (isImmutableFact(k, v)) call.set(k, v)
  return call
}

function keepImmutableFacts(call, shared) {
  for (const [k, v] of call) if (isImmutableFact(k, v)) shared.set(k, v)
}

// The run fields the post-merge re-binding compares (not in the vendored RUN_JQ).
const MERGED_RUN_JQ = '{head_branch: .head_branch, head_sha: .head_sha, head_repo: .head_repository.full_name}'

/**
 * POST-MERGE ONLY (the merge audit; the merge gate never passes `mergedPr`). Once a merged PR's
 * branch is deleted, GitHub empties `pull_requests` on every run of it (measured on #1413 and
 * #1419: 0 entries, branch 404), so the vendored binding — "the run is about this PR into the
 * default branch" — refuses every genuine guard status, and the audit accused every merge.
 *
 * This puts back the ONE entry GitHub dropped, and only when the run cannot be anything else:
 *   - the run lists NO pull request (a non-empty list is GitHub's word and is never touched);
 *   - its head repository is this repository (a fork run never binds — same as the vendored rule);
 *   - its head branch and head sha are the merged PR's;
 *   - no PR from that branch, open or closed, targets any other base (`branchIntoOtherBase`);
 *   - no PR from that branch, the merged one included, was ever retargeted (`retargeted`: the
 *     number of one with a base_ref_changed event). A current base says nothing about the base a
 *     guard run had: run against a side branch, then retargeted to main, is the same downgrade with
 *     one PR instead of two (Codex, #1416 R3), and a SIBLING retargeted to main and closed hides
 *     it from the other-base check (Codex, #1416 recheck).
 * The last two keep the vendored DOWNGRADE defence (base.ref): a spoof is a PR from the same
 * branch at the same sha into a side branch whose guard workflow was edited. That PR, closed or
 * not, still exists, so the re-binding refuses; a spoof from a DIFFERENT branch fails the
 * head-branch match. Everything else (workflow path, event, attempt, run window, artifact,
 * base sha on the default branch) is still checked by the vendored module, unchanged.
 * A refusal is recorded in `mergedPr.notes`, so the audit can say why a status was ignored; a
 * failed read of the run is recorded in `mergedPr.unreadable`, so the audit reports it as blind.
 * @param {(apiPath: string, jq: string) => string} read
 * @param {{ number: number, headSha: string, headRef: string, baseRef: string, baseSha: string,
 *           branchIntoOtherBase: boolean, retargeted: number | null, notes?: string[], unreadable?: string[] } | null} mergedPr
 */
export function withMergedPrBinding(read, mergedPr) {
  if (!mergedPr) return read
  return (apiPath, jq) => {
    const out = read(apiPath, jq)
    const m = /^repos\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/actions\/runs\/(\d+)$/.exec(apiPath)
    if (!m) return out
    const info = JSON.parse(out)
    if (!Array.isArray(info?.pull_requests) || info.pull_requests.length > 0) return out
    const refuse = (why) => {
      mergedPr.notes?.push(`run ${m[2]} lists no pull request and was not re-bound to merged PR #${mergedPr.number}: ${why}`)
      return out
    }
    if (mergedPr.retargeted) return refuse(`PR #${mergedPr.retargeted} was retargeted (it shares branch ${mergedPr.headRef}), so no PR's current base says anything about the run's`)
    if (mergedPr.branchIntoOtherBase) return refuse(`a PR from branch ${mergedPr.headRef} targets a base other than ${mergedPr.baseRef}`)
    let run
    try {
      run = JSON.parse(read(apiPath, MERGED_RUN_JQ))
    } catch (e) {
      // The vendored module turns any throw into an untrusted status, which the audit would
      // count as a missing guard (a bypass). Record it so the audit reports blindness instead.
      mergedPr.unreadable?.push(`run ${m[2]}: ${e instanceof Error ? e.message : String(e)}`)
      throw e
    }
    if (String(run?.head_repo ?? '').toLowerCase() !== m[1].toLowerCase()) return refuse(`its head repository is ${run?.head_repo ?? 'unknown'}`)
    if (run.head_branch !== mergedPr.headRef) return refuse(`its head branch is ${run.head_branch ?? 'unknown'}, not ${mergedPr.headRef}`)
    if (String(run.head_sha ?? '').toLowerCase() !== mergedPr.headSha.toLowerCase()) return refuse(`its head is ${String(run.head_sha ?? 'unknown').slice(0, 7)}, not ${mergedPr.headSha.slice(0, 7)}`)
    return JSON.stringify({
      ...info,
      pull_requests: [{ number: mergedPr.number, head: { sha: mergedPr.headSha }, base: { ref: mergedPr.baseRef, sha: mergedPr.baseSha } }],
    })
  }
}

/**
 * The provenance check for a pipeline status: a thin adapter over the vendored
 * checkGuardVerdict / checkRunProvenance. I/O, FAIL CLOSED: any read that fails or does not
 * parse is "not trusted", never "no problem found". `bind` = { prNumber, headSha }: the verdict
 * being judged, which the run must be about; a missing PR number or head is untrusted.
 *
 * A `success` status must ALSO be backed by the verdict artifact of the run it points at (that
 * run's own verdict for this context's check is success): this is what stops a spoofing run
 * from pointing its status at a genuine run that is still in progress. A status in any other
 * state (pending / failure / error) can only BLOCK, so it gets the run-level check alone — an
 * in-progress run has no artifact yet, and a failure must never need one to count.
 *
 * WHAT IS CACHED: see isImmutableFact. One verifier per readHeadChecks call, i.e. per poll.
 * @param {(args: string[]) => { ok: boolean, out?: string, err?: string }} runGh
 * @param {{ prNumber?: number|string, headSha?: string }} bind
 * @param {Map<string, string>} cache  shared across polls; only immutable facts are put in it
 */
export function makeProvenanceVerifier(runGh, bind = {}, cache = new Map(), { mergedPr = null } = {}) {
  const call = newCallCache(cache)
  const read = withMergedPrBinding(ghReader(runGh), mergedPr)
  return (status, workflowPath) => {
    // The vendored module pins the one guard workflow; a registration naming another is not something it can vouch for.
    if (workflowPath !== GUARD_WORKFLOW_PATH) {
      return { ok: false, why: `the registered workflow ${workflowPath} is not ${GUARD_WORKFLOW_PATH}, the only one the vendored provenance check knows` }
    }
    const check = GUARD_CONTEXT_CHECKS[status.context]
    if (!check) return { ok: false, why: `no verdict check is known for the context "${status.context}"` }
    const named = repoNameOf(runGh, call, cache)
    if (named.err) return { ok: false, why: named.err }
    const args = {
      read,
      repo: named.repo,
      url: status.target_url,
      bind: { prNumber: bind.prNumber, headSha: bind.headSha, createdAt: status.created_at },
      cache: call,
    }
    const verdict = status.state === 'success' ? checkGuardVerdict({ ...args, expect: { check } }) : checkRunProvenance(args)
    keepImmutableFacts(call, cache)
    if (verdict.ok) return { ok: true, why: '' }
    const runId = parseRunUrl(status.target_url)?.runId
    return { ok: false, why: runId ? `run ${runId}: ${verdict.reason}` : verdict.reason }
  }
}

/**
 * Is there a VERIFIED approval receipt for `label` on `headSha`? `actor` / `actorAt` are the login and
 * time of the label's LATEST `labeled` event (already checked to be an approver by the caller). The
 * receipt is the commit status `pipeline-approval: <label>` the approver's `labeled` run posts on
 * the exact head sha; the rules are ci-guards-run.mjs's resolveApprovals (receiptOk), through the same
 * vendored checkGuardVerdict: posted by github-actions[bot], not older than the labeling, its
 * description naming the label and the approver, its run verified and bound to this PR / head / time and
 * carrying a verdict artifact that records this label and approver, and the labeling inside that run's
 * window. A receipt on an OLDER head is on another sha and is never seen here. FAIL CLOSED.
 * @returns {{ ok: boolean, why?: string }}
 */
export function verifyApprovalReceipt(runGh, { prNumber, headSha, label, actor, actorAt }, cache = new Map()) {
  const context = receiptContext(label)
  const short = String(headSha ?? '').slice(0, 12)
  const none = `no verified \`${context}\` receipt is recorded on head ${short}`
  const reapply = `re-apply the label to record the approval for this commit`
  const res = runGh(statusesArgs(headSha))
  if (!res.ok) return { ok: false, why: `could not read the commit statuses of ${short} to find the approval receipt (${String(res.err ?? '').trim() || 'gh failed'})` }
  const parsed = parseNdjson(res.out ?? '', 'context', 'commit-status')
  if (parsed.detail) return { ok: false, why: `the commit statuses of ${short} could not be parsed (${parsed.detail})` }
  const at = Date.parse(actorAt ?? '')
  if (!Number.isFinite(at) || typeof actor !== 'string' || !actor) return { ok: false, why: 'the approval label has no readable labeling time and actor to match a receipt to' }
  const receipts = parsed.rows.filter((x) => x.context === context && x.state === 'success')
  if (receipts.length === 0) return { ok: false, why: `${none} — ${reapply}` }

  const call = newCallCache(cache)
  const read = ghReader(runGh)
  const named = repoNameOf(runGh, call, cache)
  if (named.err) return { ok: false, why: named.err }
  const notes = []
  for (const r of receipts) {
    const reject = (why) => notes.push(`receipt of ${r.created_at ?? 'an unknown time'}: ${why}`)
    if (r.creator?.login !== TRUSTED_STATUS_CREATOR) { reject(`posted by ${r.creator?.login ? `"${r.creator.login}"` : 'an unknown creator'}, not ${TRUSTED_STATUS_CREATOR}`); continue }
    if (!(Date.parse(r.created_at ?? '') >= at)) { reject('older than the latest labeling'); continue }
    const verdict = checkGuardVerdict({
      read,
      repo: named.repo,
      url: r.target_url,
      bind: { prNumber, headSha, createdAt: r.created_at },
      expect: { receipt: { label, login: actor } },
      cache: call,
    })
    if (!verdict.ok) { reject(verdict.reason); continue }
    if (String(r.description ?? '').toLowerCase() !== receiptDescription(label, actor).toLowerCase()) { reject('its description does not name this label and the approver of the latest labeling'); continue }
    if (!withinRunWindow(verdict.window, actorAt)) { reject('the labeling happened outside the window of the run that posted it'); continue }
    keepImmutableFacts(call, cache)
    return { ok: true }
  }
  keepImmutableFacts(call, cache)
  return { ok: false, why: `${none}; ${notes.length} ignored (${[...new Set(notes)].join('; ')}) — ${reapply}` }
}

/**
 * Everything `gh pr checks` used to show for a head: check runs AND legacy
 * commit statuses (Vercel). `runGh(args)` returns { ok, out, err }. Unreadable if
 * either read is; 'none' only if both are empty. Statuses come first so that on a
 * name clash the check run (the later row) is what collapseByName keeps.
 * Pipeline-verdict statuses are filtered for creator and provenance on the way in;
 * what was dropped, and why, is in `warnings`. `opts.cache` is the provenance cache and
 * `opts.prNumber` the PR the statuses must be bound to (without it every pipeline status is untrusted).
 * @returns {ChecksRead & { warnings: string[] }}
 */
export function readHeadChecks(runGh, headSha, { cache = new Map(), prNumber, mergedPr = null } = {}) {
  const runs = classifyCheckRunsRead(runGh(checkRunsArgs(headSha)), headSha)
  if (runs.verdict === 'unreadable') return { ...runs, warnings: [] }
  const statuses = classifyStatusesRead(runGh(statusesArgs(headSha)), { verify: makeProvenanceVerifier(runGh, { prNumber, headSha }, cache, { mergedPr }) })
  if (statuses.verdict === 'unreadable') return statuses
  // A pipeline verdict comes EXCLUSIVELY from a verified commit status. A check run
  // with the same name can neither satisfy nor shadow it (collapseByName keeps the later
  // row, i.e. the check run, so a job called "Hard-stop scan" reporting success would
  // replace a genuine failing status). It is dropped with a warning — unless it is red,
  // which is kept: a failing job of that name may block a merge, never allow one.
  const guarded = guardedStatusContexts()
  const warnings = [...statuses.warnings]
  const runRows = []
  for (const c of runs.checks) {
    if (!guarded.has(c.name)) {
      runRows.push(c)
    } else if (FAILING_BUCKETS.has(c.bucket)) {
      runRows.push(c)
      warnings.push(
        `a check run named "${c.name}" is ${c.state} — kept as a blocker. That name is a commit-status verdict and a check run can never satisfy it.`,
      )
    } else {
      warnings.push(
        `ignored a check run named "${c.name}" (${c.state}): that name is a commit-status verdict, so only a verified status from the pipeline-guards run can satisfy it.`,
      )
    }
  }
  const checks = [...statuses.checks, ...runRows]
  return { verdict: checks.length ? 'read' : 'none', checks, detail: '', warnings }
}
