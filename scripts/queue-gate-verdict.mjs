#!/usr/bin/env node
// scripts/queue-gate-verdict.mjs — the verdict of `Queue gate` (the `gate` job of .github/workflows/queue-gate.yml).
//
// TRUSTED CODE, like queue-gate-decide.mjs: on `merge_group` the workflow runs it from a sparse checkout of the DEFAULT
// BRANCH, never from the queue commit.
//
// The rules, all fail closed (unreadable => fail, never "clean"):
//   pull_request  ok, unless the PR head is the tip of a `gh-readonly-queue/*` ref (R1-F2): a green `Queue gate` on a queue commit
//                 would stand in for the real merge_group verdict, so that PR fails ("PR head is a merge-queue commit"), and so
//                 does an unreadable ref list (re-run). PR-level obligations and failed checks stay enforced by `npm run merge`
//                 and the merge audit. This closes only the no-edit route, not a boundary: a PR from a queue commit into a SIDE
//                 base branch whose queue-gate.yml was edited runs the attacker's YAML, never this script (README Residual 3:
//                 detective only, the merge audit refuses a required check on a queue commit that is not a merge_group run;
//                 closed only if H1 also pins those check runs; owner-accepted until H1, status in the README).
//   merge_group   `decide` succeeded; every OWED job succeeded and reported testing exactly merge_group.head_sha
//   acceptance    (`tested_sha`); every NOT-owed job was skipped; AND, at the END of the run:
//                 - no member PR head has a failed / cancelled check that is not advisory, required by GitHub or not.
//                   This is `verdictFor([], checks)` — the same predicate `npm run merge` and the audit apply, so the
//                   queue never merges what the script would refuse and never refuses what it would merge (#1745).
//                   Advisory failures (ADVISORY_CHECKS) are listed, not failing.
//                 - no member gained `needs-human` / `pipeline-blocked`, and no `pipeline-pause` / `pipeline-rollback`
//                   issue is open (Fable F6: the poster only saw these at the start of the group).
//                 - every member is accounted for (R1-B1 + R1-F1), by what it is NOW:
//                     LIVE in the queue      (listed and not settled) every pipeline-guard status (Test integrity, Hard-stop
//                                            scan, and Cross-model review when present) is verified `success`; a dropped
//                                            (provenance failed), failed, pending or missing guard fails the member, named.
//                     merged at its OWN queue commit, listed or not   settled: the PR is `MERGED`, its merge commit is the
//                                            commit the entry recorded, and that commit is on the default branch (the poster's
//                                            rule too: recheckManifest at publish, memberStanding at evaluate). The PR of a listed
//                                            non-top member is read; an unreadable or unmerged one stays live. The member that
//                                            owns the queue commit under test is never settled. A settled member's guard
//                                            statuses can no longer be verified (GitHub empties `pull_requests` on a merged PR's
//                                            runs), so they are not asked for, nor its failed checks or stop labels.
//                     anything else          (removed, merged at another commit, re-queued, unreadable) fails.
//                   One re-read first (#1770): a live member whose guards cannot be verified, or a departed one whose PR does not say
//                   merged yet, is re-classified ONCE from a fresh queue read and PR read (a predecessor can merge between the
//                   queue read and the guard read); only a member now settled by the rule above is saved, never a loop.
//                   An acceptance dispatch has no queue: its members keep the plain check rule.
//                 Acceptance with no members (`members: []`) applies only the job rules and says so; that leniency is
//                 safe because an acceptance check is never named `Queue gate`.
//
// CLI environment: MODE, PR_HEAD_SHA (pull_request: github.event.pull_request.head.sha), NEEDS (toJSON(needs)), HEAD_SHA (the sha every callee must report), MEMBERS (decide's
// `members` output: JSON [{ pr, head, commit }] on merge_group (`commit` = the entry's queue commit), [{ pr, head }] on
// acceptance; '' when unreadable), DEFAULT_BRANCH, REPO, GH_TOKEN, GITHUB_STEP_SUMMARY.
import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { EXPECTED_CHECKS, FAILING_BUCKETS, SATISFYING_BUCKETS, advisoryFailures, guardedStatusContexts, verdictFor } from './lib/expected-checks.mjs'

export const MODES = ['pull_request', 'merge_group', 'acceptance']
// decide output key -> the job it gates (needs.<job>)
export const OWED_JOBS = ['replay', 'embed', 'webkit', 'e2e']
// Labels on a member PR that stop it (today's stop conditions, kept while it is queued).
export const STOP_LABELS = ['needs-human', 'pipeline-blocked']
// Labels of open issues that stop the whole pipeline.
export const STOP_ISSUE_LABELS = ['pipeline-pause', 'pipeline-rollback']
const QUEUE_REFS_PREFIX = 'gh-readonly-queue/'

/**
 * The merge-queue refs and their tips: GET repos/<repo>/git/matching-refs/heads/gh-readonly-queue/, every page.
 * @param {(args: string[]) => { ok: boolean, out?: string, err?: string }} runGh
 * @returns {{ ref: string, sha: string }[] | null}  null = unreadable (a failed call, an unparseable or malformed row)
 */
export function readQueueTips(runGh, repo) {
  const res = runGh(['api', '--paginate', `repos/${repo}/git/matching-refs/heads/${QUEUE_REFS_PREFIX}`, '--jq', '.[] | {ref: .ref, sha: .object.sha} | tojson'])
  if (!res.ok) return null
  const out = []
  for (const line of String(res.out ?? '').split('\n')) {
    const text = line.trim()
    if (!text) continue
    let row
    try {
      row = JSON.parse(text)
    } catch {
      return null
    }
    if (typeof row?.ref !== 'string' || !/^[0-9a-f]{40}$/i.test(String(row?.sha ?? ''))) return null
    out.push({ ref: row.ref, sha: row.sha })
  }
  return out
}

/** The queue refs whose tip is `headSha`. @returns {string[]} */
export function queueTipMatches(tips, headSha) {
  const want = String(headSha ?? '').toLowerCase()
  return (tips ?? []).filter((t) => String(t.sha).toLowerCase() === want).map((t) => t.ref)
}

// The guard statuses a LIVE member must show verified: the pipeline-guards statuses owed on every PR. Cross-model review is owed
// only while ci.review_check is on (a policy this script does not read), so it is judged when it is present or was dropped.
const GUARD_OBLIGATIONS = EXPECTED_CHECKS.filter((c) => c.reportedBy === 'status' && c.when === 'always')
// checks-read.mjs classifyStatusesRead: a guard status whose provenance failed is dropped with this warning.
const DROPPED_GUARD = /^ignored the "(.+?)" status/

/** The reasons a LIVE member's guard evidence does not stand. @returns {string[]} */
function liveGuardReasons(m) {
  const reasons = verdictFor(GUARD_OBLIGATIONS, m.checks)
  const guarded = guardedStatusContexts()
  for (const c of m.checks) {
    if (guarded.has(c.name) && !SATISFYING_BUCKETS.has(c.bucket) && !FAILING_BUCKETS.has(c.bucket)) {
      reasons.push(`guard status "${c.name}" is still ${c.state || c.bucket}, not success`)
    }
  }
  for (const w of m.warnings ?? []) {
    const dropped = DROPPED_GUARD.exec(String(w))
    if (dropped) reasons.push(`guard status "${dropped[1]}" could not be verified: ${String(w).slice(0, 300)}`)
  }
  return [...new Set(reasons)]
}

/**
 * Failed non-advisory checks on each member's PR head.
 * @param {{ members: { pr: number, head?: string, checks?: object[] | null, state?: 'live' | 'settled' | 'failed', why?: string, warnings?: string[] }[] }} p
 *   `checks` are `{ name, bucket, state, link }` rows (scripts/lib/checks-read.mjs readHeadChecks); null = unreadable.
 *   `state` is classifyMembers()'s answer: 'settled' is skipped, 'failed' fails with `why`, 'live' also needs verified guard statuses
 *   (`warnings` are readHeadChecks's). A member with no `state` (acceptance) gets the plain check rule.
 * @returns {{ pr: number, reasons: string[] }[]}  only members with a reason; unreadable checks are a reason
 */
export function memberFailures({ members }) {
  const out = []
  for (const m of members ?? []) {
    if (m.state === 'settled') continue
    if (m.state === 'failed') {
      out.push({ pr: m.pr, reasons: [String(m.why ?? 'it could not be accounted for in the queue')] })
      continue
    }
    if (!Array.isArray(m.checks)) {
      out.push({ pr: m.pr, reasons: [`the checks on its head ${String(m.head ?? '').slice(0, 7)} could not be read`] })
      continue
    }
    const reasons = m.state === 'live' ? [...new Set([...verdictFor([], m.checks), ...liveGuardReasons(m)])] : verdictFor([], m.checks)
    if (reasons.length) out.push({ pr: m.pr, reasons })
  }
  return out
}

/**
 * What each member of the queue commit is NOW (R1-F1). The same rule as the poster's recheckManifest and memberStanding
 * (scripts/pipeline/lib/queue-members.mjs), applied at the end of the run: live in the queue with the same queue commit and head,
 * or settled: its PR merged AT its own queue commit and that commit on the default branch, whether or not its entry is still
 * listed (#1771: a listed predecessor's PR is read; an unreadable or unmerged one stays live). The member whose queue commit is
 * `headSha` (the commit under test) must still be live and is never settled. Everything else, unreadable included, is failed.
 * @param {object} p
 * @param {{ pr: number, head: string, commit: string }[]} p.members  decide's manifest members (oldest first)
 * @param {{ pr: number, head: string, headCommit: string | null }[] | null} p.entries  the live queue entries; null = unreadable
 * @param {string} [p.entriesWhy]
 * @param {string} p.headSha  the queue commit under test
 * @param {(pr: number) => { merged?: boolean, mergeCommit?: string | null }} p.readPr  throws when unreadable
 * @param {(sha: string) => boolean} p.onDefaultBranch
 * @returns {{ pr: number, head: string, commit: string, state: 'live' | 'settled' | 'failed', why?: string }[]}
 */
export function classifyMembers({ members, entries, entriesWhy = '', headSha, readPr, onDefaultBranch }) {
  return (members ?? []).map((m) => {
    const failed = (why) => ({ ...m, state: 'failed', why: `#${m.pr}: ${why}` })
    if (!Array.isArray(entries)) return failed(`the merge queue could not be read${entriesWhy ? ` (${entriesWhy})` : ''}`)
    const e = entries.find((x) => x.pr === m.pr)
    if (e) {
      if (e.headCommit !== m.commit || e.head !== m.head) return failed('it changed in the queue while the group ran (re-queued or its head moved)')
      // eaglewatch#1771, the poster's memberStanding rule: a predecessor (never the top entry) whose PR merged at its OWN queue commit, that
      // commit on the default branch, is settled even while its entry is still listed (GitHub empties pull_requests on its guard runs at once).
      // An unreadable or not-merged PR keeps it live: the full guard check stands.
      if (m.commit !== headSha) {
        try {
          const listedPr = readPr(m.pr)
          if (listedPr?.merged === true && String(listedPr.mergeCommit ?? '').toLowerCase() === m.commit && onDefaultBranch(m.commit)) return { ...m, state: 'settled' }
        } catch {
          // fail closed: stays live
        }
      }
      return { ...m, state: 'live' }
    }
    if (m.commit === headSha) return failed('the queue commit under test left the queue while the group ran')
    let pr
    try {
      pr = readPr(m.pr)
    } catch (err) {
      return failed(`it left the queue and its pull request could not be read (${String(err?.message ?? err).split('\n')[0].slice(0, 100)})`)
    }
    // `retry`: the PR does not say merged YET (the entry can leave the queue a moment before pulls/N flips); settleOnce re-reads it once.
    if (pr?.merged !== true) return { ...failed('it left the queue without merging its own queue commit'), retry: true }
    if (String(pr.mergeCommit ?? '').toLowerCase() !== m.commit) return failed('it left the queue without merging its own queue commit')
    if (!onDefaultBranch(m.commit)) return failed("it merged, but its merge commit is not on the default branch")
    return { ...m, state: 'settled' }
  })
}

/**
 * eaglewatch#1770: the queue is read once and each live member's guard evidence afterwards, so a predecessor that merges in between
 * has its guard statuses dropped (GitHub empties `pull_requests` on a merged PR's runs), and one that left the queue may not read
 * `merged` yet. Before failing such a member, re-classify ONCE (a fresh queue read and a fresh PR read) and take the re-read's answer
 * for a member ONLY if it is now 'settled' by classifyMembers's own rule. Anything else, a throwing re-read included, keeps the first
 * verdict: the re-read can never turn a failing member into a pass any other way, and it never loops.
 * @param {object} p
 * @param {{ pr: number, state?: string, checks?: object[] | null, warnings?: string[], retry?: boolean }[]} p.members
 *   classifyMembers()'s answer with the guard evidence of each live member attached
 * @param {() => { pr: number, state: string }[]} p.reclassify  re-reads the queue and the PRs; may throw (fails closed)
 * @returns {{ members: any[], reread: boolean }}
 */
export function settleOnce({ members, reclassify }) {
  const needs = (m) => (m.state === 'failed' && m.retry === true) || (m.state === 'live' && (!Array.isArray(m.checks) || liveGuardReasons(m).length > 0))
  if (!(members ?? []).some(needs)) return { members: members ?? [], reread: false }
  let again
  try {
    again = reclassify()
  } catch {
    return { members, reread: true }
  }
  if (!Array.isArray(again)) return { members, reread: true }
  return {
    members: members.map((m) => {
      const fresh = needs(m) ? again.find((x) => x.pr === m.pr) : null
      return fresh?.state === 'settled' ? { ...m, ...fresh } : m
    }),
    reread: true,
  }
}

/** Red ADVISORY checks on the members' heads: listed by the verdict, never failing it. @returns {{ pr, name, bucket, link, why }[]} */
export function memberAdvisories({ members }) {
  return (members ?? []).flatMap((m) => (Array.isArray(m.checks) ? advisoryFailures(m.checks).map((a) => ({ pr: m.pr, ...a })) : []))
}

/**
 * The stop conditions seen at the END of the group run.
 * @param {{ members: { pr: number, labels: string[] | null }[], issues: Record<string, number[] | null> }} p
 *   `labels` null / an `issues` entry null = unreadable (treated as a stop: a condition we cannot see may be set).
 * @returns {string[]}
 */
export function stopConditions({ members, issues }) {
  const out = []
  for (const m of members ?? []) {
    if (!Array.isArray(m.labels)) {
      out.push(`the labels of #${m.pr} could not be read`)
      continue
    }
    for (const stop of STOP_LABELS) {
      if (m.labels.some((l) => String(l).toLowerCase() === stop)) out.push(`#${m.pr} has the ${stop} label`)
    }
  }
  for (const label of STOP_ISSUE_LABELS) {
    const open = issues?.[label]
    if (!Array.isArray(open)) out.push(`the open ${label} issues could not be read`)
    else if (open.length) out.push(`${label} issue ${open.map((n) => `#${n}`).join(', ')} is open`)
  }
  return out
}

/**
 * @param {object} p
 * @param {'pull_request' | 'merge_group' | 'acceptance'} p.mode
 * @param {Record<string, { result?: string, outputs?: Record<string, string> }>} p.needs  toJSON(needs)
 * @param {{ pr: number, reasons: string[] }[] | null} [p.memberFailures]  null / omitted = members unreadable (merge_group fails)
 * @param {string[] | null | undefined} [p.stops]  stopConditions(); null / undefined = unreadable
 * @param {string[] | null} [p.queueTips]  pull_request: the queue refs whose tip is the PR head ([] = none; null = the refs could not
 *   be read; omitted = not checked)
 * @param {string} [p.headSha]  the sha every callee must report as `tested_sha` (merge_group.head_sha / the acceptance head)
 * @param {number} [p.memberCount]  acceptance: how many members the dispatch named (0 => member rules are skipped)
 * @param {{ pr: number, name: string, why?: string }[]} [p.advisory]  listed in the notes only
 * @returns {{ ok: boolean, reasons: string[], notes: string[] }}
 */
export function queueGateVerdict({ mode, needs, memberFailures: failures, stops, headSha, memberCount, advisory = [], queueTips }) {
  if (!MODES.includes(mode)) return { ok: false, reasons: [`unknown mode "${mode}"`], notes: [] }
  if (mode === 'pull_request') {
    if (queueTips === null) {
      return { ok: false, reasons: ['the merge-queue refs could not be read, so this PR head cannot be shown not to be a merge-queue commit; re-run this job'], notes: [] }
    }
    if (Array.isArray(queueTips) && queueTips.length > 0) {
      return { ok: false, reasons: [`PR head is a merge-queue commit (tip of ${queueTips.join(', ')}); \`Queue gate\` is reported by the merge_group run there, never by a pull_request`], notes: [] }
    }
    return { ok: true, reasons: [], notes: ['pull_request: reports unconditionally; PR-level obligations stay with `npm run merge` and the audit.'] }
  }

  const reasons = []
  const notes = []
  const n = needs && typeof needs === 'object' ? needs : {}

  const decide = n.decide
  if (decide?.result !== 'success') reasons.push(`decide ended ${decide?.result ?? 'missing'}, not success`)
  for (const job of OWED_JOBS) {
    const owed = decide?.outputs?.[job] === 'true'
    const got = n[job]
    if (decide?.result !== 'success') continue // already failed above; the owed set is unknown
    if (owed) {
      if (got?.result !== 'success') reasons.push(`${job} is owed but ended ${got?.result ?? 'missing'}`)
      else if (!headSha) reasons.push(`${job}: no expected sha to compare its tested_sha with`)
      else if (got.outputs?.tested_sha !== headSha) {
        reasons.push(`${job} tested ${String(got.outputs?.tested_sha ?? 'an unknown sha').slice(0, 12)}, not ${String(headSha).slice(0, 12)}`)
      }
    } else if (got?.result !== 'skipped') {
      reasons.push(`${job} is not owed but ended ${got?.result ?? 'missing'}, not skipped`)
    }
  }

  if (mode === 'acceptance' && memberCount === 0) {
    notes.push('acceptance: no members')
  } else {
    if (!Array.isArray(failures)) reasons.push('the queue members or their checks could not be read')
    else {
      for (const f of failures) for (const r of f.reasons) reasons.push(`#${f.pr}: ${r}`)
    }
    if (!Array.isArray(stops)) reasons.push('the stop conditions (member labels, pipeline-pause / pipeline-rollback issues) could not be read')
    else reasons.push(...stops)
  }
  for (const a of advisory) notes.push(`advisory (not blocking): #${a.pr} "${a.name}" failed${a.why ? ` — ${a.why}` : ''}`)
  return { ok: reasons.length === 0, reasons, notes }
}

// ── CLI plumbing ────────────────────────────────────────────────────────────────────────────────────────────────

function runGh(args) {
  const r = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return { ok: r.status === 0 && !r.error, out: r.stdout ?? '', err: (r.stderr ?? '') + (r.error ? String(r.error.message) : '') }
}

function jsonOf(res) {
  if (!res.ok) return null
  try {
    return JSON.parse(res.out)
  } catch {
    return null
  }
}

async function main(env = process.env) {
  const mode = String(env.MODE ?? '')
  let needs
  try {
    needs = JSON.parse(String(env.NEEDS ?? ''))
  } catch {
    needs = null
  }
  const repo = String(env.REPO ?? '')
  const headSha = String(env.HEAD_SHA ?? '')

  let members = null
  try {
    const parsed = env.MEMBERS ? JSON.parse(env.MEMBERS) : null
    // merge_group members also carry `commit`, the entry's queue commit: without it there is no way to tell "merged at its own
    // queue commit" from "merged elsewhere", so a member without one is a read that failed.
    const needsCommit = mode === 'merge_group'
    if (Array.isArray(parsed) && parsed.every((m) => Number.isInteger(m?.pr) && /^[0-9a-f]{40}$/.test(String(m?.head ?? '')) && (!needsCommit || /^[0-9a-f]{40}$/.test(String(m?.commit ?? ''))))) members = parsed
    // A queue commit always has at least one member: an empty list on merge_group is a read that failed.
    if (mode === 'merge_group' && members && members.length === 0) members = null
  } catch {
    members = null
  }

  let queueTips
  if (mode === 'pull_request') {
    // Cheap: one paged list of gh-readonly-queue/ refs. A PR head that is a queue commit must not carry a pull_request green.
    const headSha = String(env.PR_HEAD_SHA ?? '')
    const tips = /^[0-9a-f]{40}$/i.test(headSha) ? readQueueTips(runGh, repo) : null
    queueTips = tips === null ? null : queueTipMatches(tips, headSha)
  }

  let failures = null
  let stops = null
  let advisory = []
  if (mode !== 'pull_request' && members) {
    // Re-read at the END of the run, after the owed jobs finished: checks, labels, open stop issues.
    const { readHeadChecks } = await import('./lib/checks-read.mjs')
    const cache = new Map()
    let classified = members
    let classifyNow = null
    if (mode === 'merge_group') {
      const queue = await import('./pipeline/lib/queue-members.mjs')
      const defaultBranch = String(env.DEFAULT_BRANCH ?? '')
      const read = (apiPath, jq) => {
        const res = runGh(['api', apiPath, '--jq', jq])
        if (!res.ok) throw new Error(res.err.trim() || 'gh api failed')
        return res.out
      }
      const graphql = (query, variables) => {
        const args = ['api', 'graphql', '-f', `query=${query}`]
        for (const [k, v] of Object.entries(variables)) args.push('-f', `${k}=${v}`)
        const res = runGh(args)
        if (!res.ok) throw new Error(res.err.trim() || 'gh graphql failed')
        return JSON.parse(res.out)
      }
      classifyNow = () => {
        const got = queue.readQueueEntries({ graphql, repo, defaultBranch })
        return classifyMembers({
          members,
          entries: got.ok ? got.entries : null,
          entriesWhy: got.ok ? '' : got.reason,
          headSha,
          readPr: (pr) => JSON.parse(read(`repos/${repo}/pulls/${pr}`, '{merged: .merged, mergeCommit: .merge_commit_sha}')),
          onDefaultBranch: (sha) => queue.onDefaultBranch({ read, repo, defaultBranch, sha }),
        })
      }
      classified = classifyNow()
    }
    const firstPass = classified.map((m) => {
      if (m.state === 'settled' || m.state === 'failed') return m // nothing to read: settled by merge, or already failing
      const read = readHeadChecks(runGh, m.head, { cache, prNumber: m.pr })
      return { ...m, checks: read.verdict === 'unreadable' ? null : read.checks, warnings: read.warnings ?? [] }
    })
    // #1770: one re-read (queue + PRs) before failing a member that merged between the queue read and its guard read.
    const withChecks = classifyNow ? settleOnce({ members: firstPass, reclassify: classifyNow }).members : firstPass
    failures = memberFailures({ members: withChecks })
    advisory = memberAdvisories({ members: withChecks })
    const labelled = members.filter((_, i) => withChecks[i].state !== 'settled').map((m) => {
      const labels = jsonOf(runGh(['api', `repos/${repo}/issues/${m.pr}`, '--jq', '[.labels[].name]']))
      return { pr: m.pr, labels: Array.isArray(labels) ? labels : null }
    })
    const issues = {}
    for (const label of STOP_ISSUE_LABELS) {
      issues[label] = jsonOf(runGh(['api', `repos/${repo}/issues?state=open&labels=${label}&per_page=100`, '--jq', '[.[] | select(.pull_request == null) | .number]']))
    }
    stops = stopConditions({ members: labelled, issues })
  }

  const verdict = needs
    ? queueGateVerdict({ mode, needs, memberFailures: failures, stops, headSha, memberCount: members ? members.length : undefined, advisory, queueTips })
    : { ok: false, reasons: ['NEEDS was not valid JSON'], notes: [] }

  const text = [
    `Queue gate (${mode || 'no mode'}): ${verdict.ok ? 'ok' : 'FAILED'}`,
    ...verdict.reasons.map((r) => `- ${r}`),
    ...verdict.notes.map((r) => `- ${r}`),
  ].join('\n')
  console.log(text)
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`)
  process.exit(verdict.ok ? 0 : 1)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`queue-gate-verdict: ${err?.message ?? err}`)
    process.exit(1)
  })
}
