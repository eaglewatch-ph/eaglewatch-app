// The post-merge bypass audit, with `gh` injected so it can be tested end to end.
// scripts/audit-merged-pr.mjs is the thin CLI; see its header for WHY the audit exists.
//
// Three outcomes, never two:
//   clean      — every obliged guard reported green.
//   bypassed   — a guard was red, missing or still running at merge. Accuses; the
//                workflow files a `merge-bypass` issue.
//   unaudited  — a read could not answer. NOT an accusation (an unreadable check list
//                is not evidence of a bypass), but NOT silence either: until 2026-10 every
//                merged PR took this path for weeks ("Could not read PR #N; skipping
//                audit.") and nothing noticed, because it reported the same
//                `bypassed=false` a clean merge does. The workflow now files a separate
//                `merge-audit-blind` issue, and each skip carries gh's own stderr.

import { EXPECTED_CHECKS, expectedFor, verdictFor } from './expected-checks.mjs'
import { checkRunsArgs, readHeadChecks, statusesArgs } from './checks-read.mjs'
import { reviewCheckAt } from './review-check-policy.mjs'
import { PR_FILES_CAP, parsePrFilesOutput, prFilesApiArgs } from './merge-freshness.mjs'

/** gh's own words for a failed read, trimmed to something an issue body can carry. */
function why(res) {
  const text = String(res?.err ?? '').trim()
  return text ? text.slice(0, 1_000) : 'gh exited non-zero with no message'
}

// ── Queue merges ────────────────────────────────────────────────────────────────────────────────────────────────
// A PR that GitHub's merge queue merged is judged on ITS OWN queue commit Q (the PR's mergeCommit: Phase 0 D6 measured
// that it is the PR's own entry's queue commit), not on the PR head: what GitHub enforced on the way in was the
// `merge_group` evidence on Q. The `MergedEvent` actor is the ENQUEUER, so it proves nothing; the proof is a
// `RemovedFromMergeQueueEvent` (reason merged) whose beforeCommit is the merge commit. A PR that was dequeued and then
// merged directly has no such event and is audited as a direct merge, exactly as before.
//
// Everything below fails closed: a read that cannot answer is `unaudited` (QueueBlind; the queue audit is retried once after a pause first), and evidence that is missing,
// red, from the wrong workflow/event/sha, or newer than `merged_at` is `bypassed`.
const QUEUE_REQUIRED_CHECKS = ['Typecheck + Vitest', 'Static guards', 'Queue gate']
const QUEUE_STATUS_CONTEXTS = [
  { context: 'Test integrity', check: 'integrity' },
  { context: 'Hard-stop scan', check: 'hardstops' },
  { context: 'Cross-model review', check: 'review', onlyWithReviewCheck: true },
]
// The workflow files that decide what a queue group runs: GitHub runs them AT the queue commit (Residual 2). That includes the
// four workflows queue-gate.yml calls by local path (they decide what a group actually tests), the intake and the sweep (it holds the `actions: write` token).
const QUEUE_WATCHED_WORKFLOWS = [
  'queue-gate.yml',
  'checks.yml',
  'static-guards.yml',
  'migration-replay.yml',
  'embed-probe.yml',
  'datetime-webkit.yml',
  'e2e.yml',
  'queue-intake.yml',
  'queue-sweep.yml',
].map((f) => `.github/workflows/${f}`)
const QUEUE_EVENTS_QUERY =
  'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){' +
  'timelineItems(last:100,itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{... on RemovedFromMergeQueueEvent{reason beforeCommit{oid}}}}}}}'
const SHA_RE = /^[0-9a-f]{40}$/i

/** A read the queue audit needed could not answer: the PR is unaudited, never accused and never cleared. */
class QueueBlind extends Error {}

const ms = (iso) => Date.parse(String(iso ?? ''))
/** true when `iso` parses and is not after `limit` (ms). An unparseable time is never "before". */
const notAfter = (iso, limit) => Number.isFinite(ms(iso)) && ms(iso) <= limit

function parseNdjsonRows(out, what) {
  const rows = []
  for (const line of String(out ?? '').split('\n')) {
    const text = line.trim()
    if (!text) continue
    try {
      rows.push(JSON.parse(text))
    } catch {
      throw new QueueBlind(`could not parse a ${what} line: ${text.slice(0, 200)}`)
    }
  }
  return rows
}

/** Is this merge a queue merge? 'queue' | 'direct'; unreadable ⇒ QueueBlind. */
function isQueueMerge(gh, prNumber, mergeOid) {
  const res = gh(['api', 'graphql', '-f', `query=${QUEUE_EVENTS_QUERY}`, '-F', 'owner={owner}', '-F', 'name={repo}', '-F', `number=${prNumber}`])
  if (!res.ok) throw new QueueBlind(`could not read the merge queue events of PR #${prNumber}: ${why(res)}`)
  let nodes
  try {
    nodes = JSON.parse(res.out)?.data?.repository?.pullRequest?.timelineItems?.nodes
  } catch {
    nodes = null
  }
  if (!Array.isArray(nodes)) throw new QueueBlind(`could not read the merge queue events of PR #${prNumber}: unparseable answer`)
  const merged = nodes.some(
    (n) => String(n?.reason ?? '').toLowerCase() === 'merged' && String(n?.beforeCommit?.oid ?? '').toLowerCase() === mergeOid.toLowerCase(),
  )
  // A full page may hide the event; "no event" is then not evidence of a direct merge.
  if (!merged && nodes.length >= 100) throw new QueueBlind(`PR #${prNumber} has at least 100 merge queue events, so the list cannot prove it was merged directly.`)
  return merged ? 'queue' : 'direct'
}

/** The blob sha of `file` at `ref`: a sha, or null when the file is absent there. Any other failure ⇒ QueueBlind. */
function fileShaAt(gh, file, ref) {
  const res = gh(['api', `repos/{owner}/{repo}/contents/${file}?ref=${ref}`, '--jq', '.sha'])
  if (res.ok) {
    const sha = String(res.out ?? '').trim()
    if (!SHA_RE.test(sha)) throw new QueueBlind(`${file} at ${ref.slice(0, 8)} answered with no blob sha`)
    return sha
  }
  if (/HTTP 404|Not Found/i.test(String(res.err ?? ''))) return null
  throw new QueueBlind(`could not read ${file} at ${ref.slice(0, 8)}: ${why(res)}`)
}

/** Does a registry entry owe anything at this merge? `since` (a workflow file name) = owed only when that file existed in the merge base. */
function owedAt(gh, entry, parentSha) {
  if (!entry?.since) return true
  return fileShaAt(gh, `.github/workflows/${entry.since}`, parentSha) !== null
}

/**
 * The evidence a queue merge needed on its own queue commit.
 * @returns {{ reasons: string[], warnings: string[] }}  throws QueueBlind when a read cannot answer
 */
function auditQueueEvidence({ gh, queue, pr, qSha, parentSha, reviewOn, io }) {
  if (typeof queue.checkQueueVerdict !== 'function' || typeof queue.zipEntryText !== 'function' || typeof queue.fetchArtifactZip !== 'function') {
    throw new QueueBlind('the queue verdict checker is not available in this checkout (scripts/pipeline/lib/guard-provenance.mjs), so a queue merge cannot be audited.')
  }
  const registry = queue.registry ?? EXPECTED_CHECKS
  const mergedAt = ms(pr.mergedAt)
  if (!Number.isFinite(mergedAt)) throw new QueueBlind(`PR #${pr.number} has no readable merged_at`)
  const q = qSha.toLowerCase()

  const repoRead = gh(['api', 'repos/{owner}/{repo}', '--jq', '.full_name'])
  const repo = repoRead.ok ? String(repoRead.out ?? '').trim() : ''
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new QueueBlind(`could not read the repository name: ${repoRead.ok ? 'no name in the answer' : why(repoRead)}`)

  const reasons = []
  const warnings = []

  // ── check runs on Q
  const runsRead = gh(checkRunsArgs(qSha), { maxBuffer: 64 * 1024 * 1024 })
  if (!runsRead.ok) throw new QueueBlind(`could not read the check runs on queue commit ${q.slice(0, 8)}: ${why(runsRead)}`)
  const runRows = parseNdjsonRows(runsRead.out, 'check-run')
  const runCache = new Map()
  const workflowRun = (runId) => {
    if (!runCache.has(runId)) {
      const res = gh(['api', `repos/${repo}/actions/runs/${runId}`, '--jq', '{path: .path, event: .event, head_sha: .head_sha}'])
      let info = null
      try {
        info = res.ok ? JSON.parse(res.out) : null
      } catch {
        info = null
      }
      if (!info) throw new QueueBlind(`could not read workflow run ${runId}: ${res.ok ? 'unparseable answer' : why(res)}`)
      runCache.set(runId, info)
    }
    return runCache.get(runId)
  }
  const urlPrefix = `https://github.com/${repo}/actions/runs/`.toLowerCase()
  for (const name of QUEUE_REQUIRED_CHECKS) {
    const entry = registry.find((e) => e?.name === name)
    if (!entry?.workflow) throw new QueueBlind(`the expected-checks registry has no workflow for "${name}", so it cannot be bound to a run.`)
    if (!owedAt(gh, entry, parentSha)) {
      io.log(`  "${name}" not owed: ${entry.since} did not exist in the merge base`)
      continue
    }
    const valid = []
    const rejected = []
    for (const r of runRows.filter((x) => x?.name === name)) {
      // Only a finished run that finished before the merge is evidence; a later one cannot have gated it.
      if (r.status !== 'completed' || !notAfter(r.completed_at, mergedAt)) continue
      const m = /^(.*\/actions\/runs\/)(\d+)(?:\/job\/\d+)?$/.exec(String(r.details_url ?? ''))
      if (r.app?.slug !== 'github-actions' || !m || m[1].toLowerCase() !== urlPrefix) {
        rejected.push(`a "${name}" check run (id ${r.id}) is not from a github-actions run of this repository`)
        continue
      }
      const info = workflowRun(m[2])
      const path = String(info.path ?? '').split('@')[0]
      if (info.event !== 'merge_group' || path !== entry.workflow || String(info.head_sha ?? '').toLowerCase() !== q) {
        rejected.push(
          `a "${name}" check run came from run ${m[2]} (${path || 'unknown workflow'}, event ${info.event ?? 'unknown'}, sha ${String(info.head_sha ?? '').slice(0, 8)}), ` +
            `not a merge_group run of ${entry.workflow} on ${q.slice(0, 8)}`,
        )
        continue
      }
      valid.push(r)
    }
    valid.sort((a, b) => ms(a.completed_at) - ms(b.completed_at) || Number(a.id) - Number(b.id))
    const latest = valid[valid.length - 1]
    if (!latest) {
      reasons.push(`check "${name}" has no completed merge_group run of ${entry.workflow} on queue commit ${q.slice(0, 8)} before the merge${rejected.length ? ` (${rejected.join('; ')})` : ''}.`)
    } else if (latest.conclusion !== 'success') {
      reasons.push(`check "${name}" was ${latest.conclusion} on queue commit ${q.slice(0, 8)}.`)
    }
  }

  // ── guard statuses on Q, each backed by a queue-guards run artifact that names this PR and head
  const statusRead = gh(statusesArgs(qSha), { maxBuffer: 64 * 1024 * 1024 })
  if (!statusRead.ok) throw new QueueBlind(`could not read the statuses on queue commit ${q.slice(0, 8)}: ${why(statusRead)}`)
  const statusRows = parseNdjsonRows(statusRead.out, 'commit-status')
  const cache = new Map()
  const apiRead = (apiPath, jq) => {
    const res = gh(['api', apiPath, '--jq', jq], { maxBuffer: 16 * 1024 * 1024 })
    if (!res.ok) throw new QueueBlind(`read of ${apiPath} failed: ${why(res)}`)
    return res.out
  }
  // checkQueueVerdict turns every thrown read into { ok: false }; a failed read or download must not read as an accusation.
  let blind = null
  const read = (apiPath, jq) => {
    try {
      return apiRead(apiPath, jq)
    } catch (e) {
      blind = e
      throw e
    }
  }
  const readArtifact = ({ repo: artifactRepo, id, name }) => {
    try {
      const zip = queue.fetchArtifactZip({ repo: artifactRepo, id, name })
      if (!Buffer.isBuffer(zip)) throw new QueueBlind(`artifact ${name} did not download as bytes`)
      return queue.zipEntryText(zip, 'verdict.json')
    } catch (e) {
      blind = e
      throw e
    }
  }
  for (const { context, check, onlyWithReviewCheck } of QUEUE_STATUS_CONTEXTS) {
    if (onlyWithReviewCheck && !reviewOn) continue
    const candidates = statusRows
      .filter((x) => x?.context === context && x?.creator?.login === 'github-actions[bot]' && notAfter(x.created_at, mergedAt))
      .sort((a, b) => ms(a.created_at) - ms(b.created_at) || Number(a.id) - Number(b.id))
    const latest = candidates[candidates.length - 1]
    if (!latest) {
      reasons.push(`status "${context}" never reported on queue commit ${q.slice(0, 8)} before the merge.`)
      continue
    }
    if (latest.state !== 'success') {
      reasons.push(`status "${context}" was ${latest.state} on queue commit ${q.slice(0, 8)}.`)
      continue
    }
    blind = null
    const verdict = queue.checkQueueVerdict({ read, readArtifact, repo, url: latest.target_url, queueSha: q, pr: pr.number, head: pr.headRefOid, expect: { check }, cache })
    if (verdict?.ok !== true) {
      if (blind) throw new QueueBlind(`could not verify the queue verdict behind "${context}": ${String(blind.message).slice(0, 300)}`)
      reasons.push(`status "${context}" on queue commit ${q.slice(0, 8)} is not backed by a queue verdict for this PR: ${verdict?.reason ?? 'no reason given'}.`)
    }
  }

  // ── the PR's own copy of the gating workflows (Residual 2): a warning, never a bypass
  for (const file of QUEUE_WATCHED_WORKFLOWS) {
    if (fileShaAt(gh, file, qSha) !== fileShaAt(gh, file, parentSha)) {
      warnings.push(`PR #${pr.number} changed ${file} between its queue commit's parent and the queue commit (the group ran the PR's own copy; it needed the owner's workflow approval).`)
    }
  }
  return { reasons, warnings }
}

/**
 * The audit of a queue merge: evidence on its own queue commit Q. Same result shape as the direct audit, plus `warnings`.
 * Retried once, as the direct audit's check read is: a QueueBlind (a 503 on an artifact download, a rate-limited read) is often transient, so the whole
 * audit runs a second time after a pause and only a second QueueBlind is `unaudited`.
 */
function auditQueueMerge({ gh, queue, pr, prNumber, mergeOid, io, unaudited, sleepSync }) {
  let headerLogged = false
  const attempt = () => {
    const parentRead = gh(['api', `repos/{owner}/{repo}/commits/${mergeOid}`, '--jq', '.parents[0].sha'])
    const parentSha = parentRead.ok ? String(parentRead.out ?? '').trim() : ''
    if (!SHA_RE.test(parentSha)) {
      throw new QueueBlind(`could not read the parent of queue commit ${mergeOid.slice(0, 8)}: ${parentRead.ok ? 'no parent sha in the answer' : why(parentRead)}`)
    }
    // The Cross-model review is owed per the policy of main just before the merge, exactly as for a direct merge.
    const policy = reviewCheckAt(gh, parentSha)
    if (!policy.known) throw new QueueBlind(`Could not tell whether the Cross-model review was owed when PR #${prNumber} merged: ${policy.detail}`)
    if (!headerLogged) {
      headerLogged = true
      io.log(`PR #${pr.number} — ${pr.title}`)
      io.log(`  merged by the merge queue as ${mergeOid.slice(0, 8)}; review check in force: ${policy.on ? 'on' : 'off'} (${parentSha.slice(0, 8)})`)
    }
    const { reasons, warnings } = auditQueueEvidence({ gh, queue, pr, qSha: mergeOid, parentSha, reviewOn: policy.on, io })
    for (const w of warnings) io.warn(`WARNING  ${w}`)
    if (reasons.length === 0) {
      io.log('\nClean merge — every obliged guard reported green on the queue commit.')
      return { outcome: 'clean', outputs: { bypassed: 'false', unaudited: 'false', summary: '', detail: '' }, warnings }
    }
    const detail = [
      `PR #${pr.number} — ${pr.title}`,
      `Merged by the merge queue at ${pr.mergedAt} as ${mergeOid.slice(0, 8)}.`,
      '',
      'Problems:',
      ...reasons.map((r) => `- ${r}`),
    ].join('\n')
    io.log(`\nBYPASS DETECTED\n${detail}`)
    return { outcome: 'bypassed', outputs: { bypassed: 'true', unaudited: 'false', summary: `PR #${pr.number} merged without green guards`, detail }, warnings }
  }
  try {
    try {
      return attempt()
    } catch (e) {
      if (!(e instanceof QueueBlind)) throw e
      sleepSync(5_000)
      return attempt()
    }
  } catch (e) {
    if (e instanceof QueueBlind) return unaudited(`${e.message}\nAn unreadable queue commit is not evidence of a bypass.`)
    throw e
  }
}

/**
 * @param {{ prNumber: string, gh: (args: string[], opts?: { maxBuffer?: number }) => { ok: boolean, out: string, err?: string },
 *           sleepSync?: (ms: number) => void, io?: { log: Function, warn: Function, error: Function },
 *           env?: { GITHUB_RUN_ID?: string },
 *           queue?: { checkQueueVerdict?: Function, zipEntryText?: Function, fetchArtifactZip?: (a: { repo: string, id: string, name: string }) => Buffer, registry?: object[] } }} opts
 *   `queue` switches on queue-merge detection: omitted, every merge is audited as a direct merge (today's behaviour). The three
 *   functions are the vendored guard-provenance ones plus a binary-safe artifact download (injected, never imported here).
 * @returns {{ outcome: 'clean' | 'bypassed' | 'unaudited' | 'not-merged', outputs: { bypassed: string, unaudited: string, summary: string, detail: string } }}
 */
export function runMergeAudit({ prNumber, gh, sleepSync = () => {}, io = console, env = {}, queue = null }) {
  const unaudited = (reason) => {
    io.error(reason)
    return {
      outcome: 'unaudited',
      outputs: {
        bypassed: 'false',
        unaudited: 'true',
        summary: 'Merge audit could not read a merged PR',
        detail: `PR #${prNumber} was merged but NOT audited — a bypass there would go unseen.\n\n${reason}`,
      },
    }
  }

  const view = gh(['pr', 'view', prNumber, '--json', 'number,title,mergedAt,mergeCommit,headRefOid,headRefName,baseRefName,baseRefOid,isCrossRepository'])
  if (!view.ok || !view.out.trim()) {
    return unaudited(`Could not read PR #${prNumber}: ${why(view)}`)
  }
  let pr
  try {
    pr = JSON.parse(view.out)
  } catch {
    return unaudited(`Could not parse \`gh pr view\` output for PR #${prNumber}: ${view.out.slice(0, 200)}`)
  }
  // Only reachable by hand (workflow_dispatch): judging an open PR would accuse it of
  // checks it has not finished running yet.
  if (!pr.mergedAt) {
    io.error(`PR #${prNumber} is not merged; nothing to audit.`)
    return { outcome: 'not-merged', outputs: { bypassed: 'false', unaudited: 'false', summary: '', detail: '' } }
  }
  // A merge the queue made is judged on its own queue commit (above); everything below is the direct-merge audit.
  const queueMergeOid = String(pr.mergeCommit?.oid ?? '')
  if (queue && SHA_RE.test(queueMergeOid)) {
    try {
      // the detection read is retried once like the queue reads below (auditQueueMerge retries its own): one transient failure must not file a blind-audit issue
      let detected
      try {
        detected = isQueueMerge(gh, prNumber, queueMergeOid)
      } catch (e) {
        if (!(e instanceof QueueBlind)) throw e
        sleepSync(5_000)
        detected = isQueueMerge(gh, prNumber, queueMergeOid)
      }
      if (detected === 'queue') return auditQueueMerge({ gh, queue, pr, prNumber, mergeOid: queueMergeOid, io, unaudited, sleepSync })
    } catch (e) {
      if (e instanceof QueueBlind) return unaudited(`${e.message}\nAn unreadable queue record is not evidence of a bypass.`)
      throw e
    }
  }
  // `gh pr view --json files` stops at the first 100 files, so a check owed only by file
  // 101+ (a migration → the replay guards) would never be expected and its bypass never
  // seen. Page through GET pulls/<n>/files the way the merge gate does. A merged PR's head
  // no longer moves, so no head binding is needed here.
  const filesRead = gh(prFilesApiArgs(prNumber), { maxBuffer: 64 * 1024 * 1024 })
  const changedFiles = filesRead.ok ? parsePrFilesOutput(filesRead.out) : null
  if (!changedFiles) {
    return unaudited(
      `Could not read the files PR #${prNumber} changes: ${filesRead.ok ? 'unparseable output' : why(filesRead)}`,
    )
  }
  if (changedFiles.length >= PR_FILES_CAP) {
    // GitHub stops the endpoint at PR_FILES_CAP: a check owed only by a file past the cap is
    // not expected below, so this audit can miss a bypass then — never invent one.
    io.error(`WARN: PR #${prNumber} lists ${changedFiles.length} files, GitHub's cap (${PR_FILES_CAP}); the list may be cut off.`)
  }

  // Judged the way the merge gate judges them: every check run on the PR's head,
  // the latest completed one per name — NOT `gh pr checks`, whose name-dedupe picks
  // arbitrarily on a started_at tie (PR #1247; see selectLatestRunPerCheck in
  // scripts/lib/expected-checks.mjs). headRefOid still names the head after a merge.
  //
  // Retried once, for the same reason readMergeState() in scripts/lib/merge-gate.mjs is:
  // this is a single read whose failure used to become a public accusation, and a
  // transient may still be in effect on the first attempt.
  if (typeof pr.headRefOid !== 'string' || !pr.headRefOid) {
    return unaudited(`Could not read the head commit of PR #${prNumber}.`)
  }
  // GitHub forgets which PR a guard run was about once the merged branch is deleted; the
  // binding is re-established from the PR itself (withMergedPrBinding in checks-read.mjs). That
  // needs every PR ever opened from this branch: one into another base is a possible downgrade
  // spoof, and then nothing is re-bound. A fork PR is never re-bound (as the vendored rule).
  let mergedPr = null
  if (!pr.isCrossRepository && typeof pr.headRefName === 'string' && pr.headRefName && typeof pr.baseRefName === 'string' && pr.baseRefName) {
    const siblings = gh(['pr', 'list', '--head', pr.headRefName, '--state', 'all', '--limit', '1000', '--json', 'number,baseRefName'])
    let list = null
    try {
      list = siblings.ok ? JSON.parse(siblings.out) : null
    } catch {
      list = null
    }
    if (!Array.isArray(list)) {
      return unaudited(`Could not list the PRs from branch ${pr.headRefName}: ${siblings.ok ? 'unparseable output' : why(siblings)}`)
    }
    // A full page may not be all of them, and a PR into another base past the limit would go unseen.
    if (list.length >= 1000) {
      return unaudited(`Branch ${pr.headRefName} has at least 1000 PRs, so the list cannot prove none targets another base.`)
    }
    // A PR retargeted at any point could have run its guards against a side branch (whose
    // workflow was edited) and then been pointed at main: its CURRENT base proves nothing about
    // the run's. GitHub records every retarget as a base_ref_changed event, so any one refuses —
    // on the merged PR or on ANY other PR from the branch (one retargeted to main and closed has
    // main as its current base, and only its history shows the side branch).
    let retargeted = null
    const numbers = [pr.number, ...list.map((p) => p?.number).filter((n) => Number.isInteger(n) && n !== pr.number)]
    for (const n of numbers) {
      const events = gh(['api', '--paginate', `repos/{owner}/{repo}/issues/${n}/events?per_page=100`, '--jq', '.[].event'])
      if (!events.ok) {
        return unaudited(`Could not read the event history of PR #${n}: ${why(events)}`)
      }
      if (events.out.split('\n').some((e) => e.trim() === 'base_ref_changed')) {
        retargeted = n
        break
      }
    }
    mergedPr = {
      number: pr.number,
      headSha: pr.headRefOid,
      headRef: pr.headRefName,
      baseRef: pr.baseRefName,
      baseSha: String(pr.baseRefOid ?? ''),
      branchIntoOtherBase: list.some((p) => p?.number !== pr.number && p?.baseRefName !== pr.baseRefName),
      retargeted,
      notes: [],
      unreadable: [],
    }
  }
  // `unreadable` is per attempt: a read that failed once and then answered is not blind.
  const readChecks = () => {
    if (mergedPr) mergedPr.unreadable = []
    return readHeadChecks(gh, pr.headRefOid, { prNumber: pr.number, mergedPr })
  }
  let read = readChecks()
  if (read.verdict === 'unreadable') {
    sleepSync(1_000)
    read = readChecks()
  }

  // An unreadable check list is not evidence of anything. Accusing loses the audit's
  // credibility, so this is `unaudited`, and the broken-main tripwire still covers main
  // independently.
  if (read.verdict === 'unreadable') {
    return unaudited(
      `Could not read checks for PR #${prNumber}: ${read.detail}\n` +
        `An unreadable check list is not evidence of a bypass.`,
    )
  }
  // The re-binding could not read a guard run, so its status was dropped for a failed read,
  // not for its provenance: that is blindness, not evidence of a bypass.
  if (mergedPr?.unreadable?.length) {
    return unaudited(`Could not read the guard run of PR #${prNumber} to re-bind it: ${[...new Set(mergedPr.unreadable)].join('; ')}`)
  }
  const checks = read.checks
  // A pipeline status ignored for its creator or its run's provenance (see "Whose word
  // counts" in scripts/lib/expected-checks.mjs) is named, not silently dropped; with
  // it gone the audit reports the guard as never having reported — a bypass.
  for (const w of read.warnings ?? []) io.warn(`WARNING  ${w}`)
  for (const n of new Set(mergedPr?.notes ?? [])) io.warn(`WARNING  ${n}`)

  // Whether the Cross-model review was owed is decided by main as it stood just BEFORE this merge (the first
  // parent of the merge commit): that is the pipeline-guards.yml, and the ci.review_check, that judged the PR.
  // Not the local REVIEW_CHECK, which would call every PR merged before the switch went on - and the PR that
  // turned it on - a bypass (scripts/lib/review-check-policy.mjs). Unreadable is not evidence: unaudited.
  const mergeOid = String(pr.mergeCommit?.oid ?? '')
  if (!mergeOid) {
    return unaudited(`PR #${prNumber} has no merge commit to read the review check policy in force at its merge.`)
  }
  const mergeCommit = gh(['api', `repos/{owner}/{repo}/commits/${mergeOid}`, '--jq', '.parents[0].sha'])
  const parentSha = mergeCommit.ok ? String(mergeCommit.out ?? '').trim() : ''
  if (!/^[0-9a-f]{40}$/i.test(parentSha)) {
    return unaudited(
      `Could not read the parent of merge commit ${mergeOid.slice(0, 8)} of PR #${prNumber} to find the review check policy in force: ` +
        `${mergeCommit.ok ? 'no parent sha in the answer' : why(mergeCommit)}`,
    )
  }
  const policy = reviewCheckAt(gh, parentSha)
  if (!policy.known) {
    return unaudited(
      `Could not tell whether the Cross-model review was owed when PR #${prNumber} merged: ${policy.detail}\n` +
        `An unreadable policy is not evidence of a bypass.`,
    )
  }
  io.log(`review check in force at merge: ${policy.on ? 'on' : 'off'} (${parentSha.slice(0, 8)})`)

  const expected = expectedFor(changedFiles, { reviewCheck: policy.on })
  // A check still pending at merge time verified nothing — merging without waiting
  // is itself a bypass, so fold it into the same verdict rather than ignoring it. The ONLY
  // exemption is this audit's own run (logged, never silent): it fires on `pull_request: closed`,
  // so its job is an open check run on the PR head while it reads (issue #1434). Every other
  // pending row is a bypass, however late it started: rows are already collapsed to the latest
  // per name, so a pending row posted after the merge can hide an earlier failure of the same
  // name, and started_at is execution start, not creation (a run queued before the merge can
  // start after it).
  const ownRun = /^\d+$/.test(String(env.GITHUB_RUN_ID ?? '')) ? `/actions/runs/${env.GITHUB_RUN_ID}/` : null
  const pending = []
  for (const c of checks.filter((x) => x.bucket === 'pending')) {
    if (ownRun && String(c.link ?? '').includes(ownRun)) {
      io.log(`  ignored "${c.name}": this audit's own run`)
    } else {
      pending.push(c.name)
    }
  }
  const reasons = [
    ...verdictFor(expected, checks),
    ...pending.map((n) => `check "${n}" was still running when this PR was merged.`),
  ]

  io.log(`PR #${pr.number} — ${pr.title}`)
  io.log(`  ${changedFiles.length} file(s) changed`)
  io.log(`  obliged guards: ${expected.map((e) => e.name).join(', ') || 'none'}`)
  io.log(`  checks reported: ${checks.map((c) => `${c.name}=${c.bucket}`).join(', ') || 'none'}`)

  if (reasons.length === 0) {
    io.log('\nClean merge — every obliged guard reported green.')
    return { outcome: 'clean', outputs: { bypassed: 'false', unaudited: 'false', summary: '', detail: '' } }
  }

  const summary = `PR #${pr.number} merged without green guards`
  const detail = [
    `PR #${pr.number} — ${pr.title}`,
    `Merged at ${pr.mergedAt}${pr.mergeCommit?.oid ? ` as ${pr.mergeCommit.oid.slice(0, 8)}` : ''}.`,
    '',
    'Problems:',
    ...reasons.map((r) => `- ${r}`),
  ].join('\n')

  io.log(`\nBYPASS DETECTED\n${detail}`)
  return { outcome: 'bypassed', outputs: { bypassed: 'true', unaudited: 'false', summary, detail } }
}
