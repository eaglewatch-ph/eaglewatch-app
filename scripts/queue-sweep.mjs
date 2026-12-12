#!/usr/bin/env node
// scripts/queue-sweep.mjs — the sweeper of `Queue sweep` (.github/workflows/queue-sweep.yml, issue #3367).
//
// WHAT IT STOPS. GitHub deletes a doomed merge-queue group's `gh-readonly-queue/...` ref when it rebuilds the entries behind an
// ejected one, but it does NOT cancel that group's workflow runs: they burn CI minutes until their own end (measured 2026-12-09
// and 2026-12-10: ~150 Ubicloud min per zombie, ~45% of it after the ejection). Every merge-queue group starts one sweeper. It
// cancels the still-running OLDER groups of ITS OWN PR, and only with affirmative proof that they were replaced by the sweeper's
// own, live group. A wrong cancel removes the PR from the queue and spends its one automatic re-queue (never a bad merge), so every
// ambiguity skips.
//
// TRUSTED CODE: on `merge_group` the workflow runs it from a sparse checkout of the DEFAULT BRANCH, never from the queue commit.
// It imports one vendored reader (scripts/pipeline/lib/queue-members.mjs) and owns every other read (its ref read included), so
// the trusted set stays small. Exit 0 always: a broken sweeper must never add a red check to the live group's sha.
//
// ORDER rests on the SELF-LIVENESS GATE: the sweeper's own ref + sha must be the live group of its PR's entry at the start and
// again immediately before EACH cancel (own ref read directly, plus the queue entry). A sweeper whose own group is gone is itself
// the zombie and cancels nothing. A run's `created_at` is NOT a clock (GitHub creates a group's runs up to ~2 min late, out of
// group order), so it is only an extra skip.
//
// PROOFS for a candidate group sha (all of them; the first miss skips the whole sha and names the rule):
//   P1  not live: no queue entry has it as `headCommit` and no queue ref tip carries it
//   P2  off the default branch (compare <sha>...<default> = behind | diverged); on it or unreadable = skip
//   P3  the PR's newest queue-timeline event is ADDED (the live entry was never removed after its add), and the timeline is whole
//   P4  the sha is the `beforeCommit` of NO removal event of the PR (a failed group is exactly that commit)
//   P5  the group commit's committer date EQUALS the live entry's ADDED time: it was built for the same entry the sweeper serves,
//       not for an earlier entry of the same PR (a removed-and-re-added PR; #3482/#3483 on 2026-12-10)
//
// MODES (`QUEUE_SWEEP`): off (default, anything unknown) | dry (reads and reports, never cancels) | on (cancels, at most
// QUEUE_SWEEP_LIMIT distinct shas per sweep, default 1). `QUEUE_SWEEP_TARGET=<run_id>:<attempt>` is honoured under `dry`: the one
// run it names is cancelled when every rule passes for it; every other eligible run is only reported `would-cancel`.
//
// CLI environment: QUEUE_SWEEP, QUEUE_SWEEP_TARGET, QUEUE_SWEEP_LIMIT, GH_TOKEN, REPO, DEFAULT_BRANCH, OWN_RUN_ID (github.run_id),
// OWN_REF (merge_group.head_ref), OWN_SHA (merge_group.head_sha), GITHUB_STEP_SUMMARY.
import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseQueueRef, readQueueEntries } from './pipeline/lib/queue-members.mjs'

export const SHA40 = /^[0-9a-f]{40}$/
export const ACTIVE_STATUSES = ['queued', 'in_progress', 'waiting']
/** Entry states a live group can be in; UNMERGEABLE and anything unknown aborts. */
export const LIVE_ENTRY_STATES = ['AWAITING_CHECKS', 'QUEUED', 'MERGEABLE', 'LOCKED']
/** The checks a group owes on its own sha (the sha-recurrence warning looks for these). */
export const REQUIRED_CHECK_NAMES = ['Typecheck + Vitest', 'Static guards', 'Queue gate']
export const START_RATE_FLOOR = 200
export const START_GRAPHQL_FLOOR = 100
/** GraphQL points the live group's Queue gate may still need. */
export const GATE_GRAPHQL_RESERVE = 50
/** Calls the Queue gate of the live group may still need (it fails closed on an unreadable read): never spend into this. */
export const GATE_RATE_RESERVE = 150
export const LISTED_PAGES = 3
export const RUN_CAP = 12
export const POLL_INTERVAL_MS = 5000
export const POLL_MAX = 12
export const DEADLINE_MS = 210_000
export const MAX_LIMIT = 10
/** Most core calls one sweeper spends before its proofs: rate reads, own run, the run listing (3 statuses x LISTED_PAGES), the tips, the check runs. */
const DISCOVERY_CALLS = 4 + LISTED_PAGES * ACTIVE_STATUSES.length
/** Below this much time left no POST is sent: a killed POST would leave the cancel's outcome unknown. */
export const MIN_POST_MS = 5000
const PROOF_CALLS = 2 // per candidate sha: the commit and the compare
const CALLS_PER_RUN = 6 // run, tips, entries, own ref, POST, one re-read after a refused POST

const TIMELINE_QUERY =
  'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){'
  + 'timelineItems(last:50,itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT,REMOVED_FROM_MERGE_QUEUE_EVENT]){pageInfo{hasPreviousPage} nodes{__typename '
  + '... on AddedToMergeQueueEvent{createdAt} ... on RemovedFromMergeQueueEvent{createdAt reason beforeCommit{oid}}}}}}}'

// The live entry's enqueue time. Read here, in the sweep's own query: the vendored entry reader is shared with the Queue gate.
const ENQUEUED_QUERY = 'query($owner:String!,$name:String!,$branch:String!){repository(owner:$owner,name:$name){mergeQueue(branch:$branch){'
  + 'entries(first:100){pageInfo{hasNextPage} nodes{id enqueuedAt}}}}}'

const firstLine = (err) => String(err?.message ?? err).split('\n')[0].slice(0, 160)

/** A short `gh-readonly-queue/<default>/pr-N-<base>` for either spelling, plus the parsed parts; null when it is not a queue ref of that base. */
export function canonicalQueueRef(ref, defaultBranch) {
  const parsed = parseQueueRef(ref, defaultBranch)
  if (!parsed) return null
  return { ...parsed, name: `gh-readonly-queue/${defaultBranch}/pr-${parsed.pr}-${parsed.baseSha}` }
}

/** 'off' | 'dry' | 'on' (anything unknown is off). */
export function parseMode(raw) {
  const v = String(raw ?? '').trim()
  return v === 'dry' || v === 'on' ? v : 'off'
}

/** { runId, attempt } from `<run_id>:<attempt>`, or null. */
export function parseTarget(raw) {
  const m = /^([1-9][0-9]{0,15}):([1-9][0-9]{0,5})$/.exec(String(raw ?? '').trim())
  return m ? { runId: Number(m[1]), attempt: Number(m[2]) } : null
}

/** Distinct shas per sweep: unset / invalid = 1, at most MAX_LIMIT. */
export function parseLimit(raw) {
  const text = String(raw ?? '').trim()
  if (!/^[0-9]+$/.test(text)) return 1
  return Math.min(Math.max(Number(text), 1), MAX_LIMIT)
}

const epochSeconds = (iso) => {
  const t = Date.parse(String(iso ?? ''))
  return Number.isFinite(t) ? Math.floor(t / 1000) : null
}

/** One gh call may not outlive this: a hung gh would otherwise run past the internal deadline into the job's kill (no summary). */
export const GH_CALL_TIMEOUT_MS = 30_000

/**
 * The default `gh` runner: { ok, out, err }. Tests inject their own (`spawn` too, for the timeout). The client caps `timeoutMs` at the
 * time left before the sweep's deadline.
 * @param {string[]} args
 * @param {number} [timeoutMs]
 * @param {(cmd: string, args: string[], opts: object) => { status: number | null, stdout?: any, stderr?: any, error?: Error }} [spawn]
 */
export function spawnGh(args, timeoutMs = GH_CALL_TIMEOUT_MS, spawn = spawnSync) {
  const res = spawn('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs })
  return { ok: res.status === 0 && !res.error, out: res.stdout ?? '', err: res.stderr || String(res.error?.message ?? '') }
}

/**
 * REST / GraphQL over an injected `runGh`. A failed call throws an Error whose message starts with the first stderr line.
 * `msLeft` = the time left before the sweep's deadline: a call gets at most that (none once it is spent), so no chain of calls can outlive it.
 */
export function makeClient({ runGh, repo, msLeft = () => Infinity }) {
  const stats = { calls: 0, posts: [] }
  const run = (args) => {
    const left = msLeft()
    if (left <= 0) throw new Error('the sweep deadline passed')
    stats.calls++
    const res = runGh(args, Math.min(GH_CALL_TIMEOUT_MS, left))
    if (!res.ok) throw new Error(String(res.err ?? '').trim().split('\n')[0] || 'gh api failed')
    return res.out
  }
  const read = (apiPath, jq) => run(['api', apiPath, ...(jq ? ['--jq', jq] : [])])
  const readJson = (apiPath) => JSON.parse(read(apiPath))
  const post = (apiPath) => {
    stats.posts.push(apiPath)
    return run(['api', '--method', 'POST', apiPath])
  }
  const graphql = (query, variables) => {
    const args = ['api', 'graphql', '-f', `query=${query}`]
    for (const [k, v] of Object.entries(variables)) args.push(typeof v === 'number' ? '-F' : '-f', `${k}=${v}`)
    return JSON.parse(run(args))
  }
  return { repo, stats, read, readJson, post, graphql }
}

/** The merge-queue refs and their tips: one page of matching-refs. null = unreadable (or a full page: more than the sweeper reads). */
export function readTips(client, defaultBranch) {
  let rows
  try {
    rows = client.readJson(`repos/${client.repo}/git/matching-refs/heads/gh-readonly-queue/?per_page=100`)
  } catch {
    return null
  }
  if (!Array.isArray(rows) || rows.length >= 100) return null
  const out = []
  for (const row of rows) {
    const sha = String(row?.object?.sha ?? '').toLowerCase()
    if (typeof row?.ref !== 'string' || !SHA40.test(sha)) return null
    out.push({ ref: row.ref, sha, name: canonicalQueueRef(row.ref, defaultBranch)?.name ?? null })
  }
  return out
}

/** Three-way: the default branch holds `sha` ('on-default'), does not ('off-default'), or the read said nothing usable ('unknown'). */
export function compareToDefault({ read, repo, defaultBranch, sha }) {
  if (!SHA40.test(String(sha ?? ''))) return 'unknown'
  let status
  try {
    status = String(read(`repos/${repo}/compare/${sha}...${encodeURIComponent(defaultBranch)}`, '.status')).trim()
  } catch {
    return 'unknown'
  }
  if (status === 'identical' || status === 'ahead') return 'on-default'
  if (status === 'behind' || status === 'diverged') return 'off-default'
  return 'unknown'
}

/**
 * The PR's queue timeline reduced to what P3-P5 need: { ok, addedAt (newest ADDED, ISO), newestIsAdded, removals: [{ at, before }] } or { ok: false, reason }.
 * A truncated timeline, a tie between an add and a removal at the newest second, an unreadable event or an unreadable removal commit is not ok.
 */
export function readTimeline(client, { owner, name, pr }) {
  let reply
  try {
    reply = client.graphql(TIMELINE_QUERY, { owner, name, number: pr })
  } catch (err) {
    return { ok: false, reason: `the PR's queue timeline could not be read (${firstLine(err)})` }
  }
  const items = (reply?.data ?? reply)?.repository?.pullRequest?.timelineItems
  if (!items || !Array.isArray(items.nodes)) return { ok: false, reason: 'the PR timeline reply is malformed' }
  if (items.pageInfo?.hasPreviousPage !== false) return { ok: false, reason: 'the PR timeline is truncated (older events are not read)' }
  const events = []
  for (const n of items.nodes) {
    const at = epochSeconds(n?.createdAt)
    if (at === null) return { ok: false, reason: 'a timeline event has no readable time' }
    if (n.__typename === 'AddedToMergeQueueEvent') events.push({ type: 'added', at, iso: n.createdAt })
    else if (n.__typename === 'RemovedFromMergeQueueEvent') {
      const before = String(n.beforeCommit?.oid ?? '').toLowerCase()
      if (!SHA40.test(before)) return { ok: false, reason: 'a removal event has no readable beforeCommit' }
      events.push({ type: 'removed', at, iso: n.createdAt, before })
    } else return { ok: false, reason: 'an unknown timeline event type' }
  }
  const newestAt = Math.max(-1, ...events.map((e) => e.at))
  const newest = events.filter((e) => e.at === newestAt)
  if (newest.length === 0) return { ok: false, reason: 'the PR has no queue events' }
  if (new Set(newest.map((e) => e.type)).size > 1) return { ok: false, reason: 'an add and a removal share the newest second (order unprovable)' }
  const added = events.filter((e) => e.type === 'added')
  return {
    ok: true,
    newestIsAdded: newest[0].type === 'added',
    addedAt: added.length ? added.reduce((a, b) => (b.at >= a.at ? b : a)).at : null,
    removals: events.filter((e) => e.type === 'removed').map((e) => ({ at: e.at, before: e.before })),
  }
}

/** The epoch seconds of the entry's `enqueuedAt` (by entry id), or null when unreadable / absent / paged. */
export function readEnqueuedAt(client, { owner, name, defaultBranch, entryId }) {
  try {
    const entries = (client.graphql(ENQUEUED_QUERY, { owner, name, branch: defaultBranch }).data ?? {}).repository?.mergeQueue?.entries
    if (!entries || !Array.isArray(entries.nodes) || entries.pageInfo?.hasNextPage) return null
    return epochSeconds(entries.nodes.find((n) => n?.id === entryId)?.enqueuedAt)
  } catch {
    return null
  }
}

/**
 * The live anchor: exactly one live entry for the sweeper's PR, on the sweeper's own sha and base, in a live state.
 * `pin` ({ id, head }) additionally requires the entry identity unchanged (remove / re-add = a new entry id).
 * @returns {{ ok: true, entry: object } | { ok: false, reason: string }}
 */
export function findAnchor({ entries, own, ownSha, defaultBranch, pin = null }) {
  const mine = entries.filter((e) => e.pr === own.pr)
  if (mine.length !== 1) return { ok: false, reason: mine.length === 0 ? `#${own.pr} has no live queue entry` : `#${own.pr} has ${mine.length} queue entries` }
  const [e] = mine
  if (e.headCommit !== ownSha) return { ok: false, reason: `the entry of #${own.pr} is on ${String(e.headCommit).slice(0, 7)}, not on this group ${ownSha.slice(0, 7)}` }
  if (e.baseCommit !== own.baseSha) return { ok: false, reason: `the entry of #${own.pr} has another base commit than this group's ref` }
  if (e.prBase !== defaultBranch) return { ok: false, reason: `#${own.pr} is queued into ${e.prBase || '(unknown)'}, not ${defaultBranch}` }
  if (!LIVE_ENTRY_STATES.includes(e.state)) return { ok: false, reason: `the entry of #${own.pr} is ${e.state || '(unknown state)'}` }
  if (pin && (e.id !== pin.id || e.head !== pin.head)) return { ok: false, reason: `the entry of #${own.pr} changed identity (removed and re-added, or its head moved)` }
  return { ok: true, entry: e }
}

/** Which live group a run's sha belongs to (v3 item 3), or null. */
export function liveControl({ sha, ownSha, entries, tips }) {
  if (sha === ownSha) return 'kept-live:own'
  if (entries.some((e) => e.headCommit === sha)) return 'kept-live:other-pr'
  if (tips.some((t) => t.sha === sha)) return 'kept-live:in-queue'
  return null
}

function listRuns(client) {
  const byId = new Map()
  for (const status of ACTIVE_STATUSES) {
    for (let page = 1; ; page++) {
      if (page > LISTED_PAGES) return { ok: false, reason: `more than ${LISTED_PAGES} pages of ${status} merge_group runs` }
      let reply
      try {
        reply = client.readJson(`repos/${client.repo}/actions/runs?event=merge_group&status=${status}&per_page=100&page=${page}`)
      } catch (err) {
        return { ok: false, reason: `the ${status} runs could not be listed (${firstLine(err)})` }
      }
      const rows = reply?.workflow_runs
      if (!Array.isArray(rows)) return { ok: false, reason: `the ${status} run list is malformed` }
      for (const r of rows) {
        if (!Number.isInteger(r?.id)) return { ok: false, reason: 'a listed run has no id' }
        const seen = byId.get(r.id)
        if (!seen || (Number(r.run_attempt) || 0) > (Number(seen.run_attempt) || 0)) byId.set(r.id, r)
      }
      if (rows.length < 100) break
    }
  }
  return { ok: true, runs: [...byId.values()] }
}

const blankCounters = () => ({
  listed: 0,
  candidates: 0,
  candidateShas: 0,
  ineligible: 0,
  otherPrRuns: 0,
  keptLive: { own: 0, otherPr: 0, inQueue: 0 },
  skippedUnproven: 0,
  /** @type {Record<string, number>} */
  rules: {},
  unreadable: 0,
  wouldCancel: 0,
  beyondLimit: 0,
  completedBeforePost: 0,
  cancelAccepted: 0,
  cancelConfirmed: 0,
  cancelPendingAtDeadline: 0,
  cancelRefused: 0,
  terminalNotCancelled: 0,
  selfSuperseded: false,
  aborted: null,
  warnings: 0,
})

/**
 * One sweep. Never throws; returns { counters, calls, posts }.
 * @param {{ env: Record<string,string|undefined>, runGh?: Function, now?: () => number, sleep?: (ms:number) => Promise<void>, log?: (line: string) => void }} args
 */
export async function runSweep({ env, runGh = spawnGh, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {} }) {
  const started = now()
  const c = blankCounters()
  const mode = parseMode(env.QUEUE_SWEEP)
  const limit = parseLimit(env.QUEUE_SWEEP_LIMIT)
  const target = mode === 'dry' ? parseTarget(env.QUEUE_SWEEP_TARGET) : null
  const repo = String(env.REPO ?? '')
  const defaultBranch = String(env.DEFAULT_BRANCH ?? '')
  const client = makeClient({ runGh, repo, msLeft: () => DEADLINE_MS - (now() - started) })
  const result = () => ({ counters: c, calls: client.stats.calls, posts: [...client.stats.posts], mode })
  const warn = (line) => {
    c.warnings++
    log(`::warning::${line}`)
  }
  // A read that failed because the sweep's own deadline ended it is the deadline, never an unreadable input: a slow sweep is not a broken one.
  const abort = (kind, why) => {
    if (kind === 'unreadable' && pastDeadline()) {
      kind = 'deadline'
      why = `the deadline passed (${why})`
    }
    c.aborted = `${kind}: ${why}`
    if (kind === 'unreadable') c.unreadable++
    log(`sweep aborted (${kind}): ${why}. Nothing was cancelled.`)
    if (kind === 'unreadable') warn(`queue sweep could not read what it needs (${why}); a broken sweeper looks like a quiet queue`)
    return result()
  }
  const pastDeadline = () => now() - started >= DEADLINE_MS

  if (mode === 'off') {
    if (String(env.QUEUE_SWEEP ?? '').trim() !== '' && String(env.QUEUE_SWEEP).trim() !== 'off') log(`QUEUE_SWEEP="${env.QUEUE_SWEEP}" is not off|dry|on: treated as off`)
    log('queue sweep: off')
    return result()
  }
  log(`queue sweep: ${mode}${target ? ` (target ${target.runId}:${target.attempt})` : ''}, limit ${limit}`)
  if (mode === 'dry' && String(env.QUEUE_SWEEP_TARGET ?? '').trim() !== '' && !target) warn(`QUEUE_SWEEP_TARGET="${env.QUEUE_SWEEP_TARGET}" is not <run_id>:<attempt>: no target, pure dry run`)

  // 1. self
  const own = canonicalQueueRef(env.OWN_REF, defaultBranch)
  const ownSha = String(env.OWN_SHA ?? '')
  const ownRunId = Number(env.OWN_RUN_ID)
  if (!own || !SHA40.test(ownSha) || !Number.isInteger(ownRunId) || ownRunId <= 0 || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo)) {
    return abort('unreadable', 'its own ref, sha, run id or repository is missing or malformed')
  }
  const [owner, name] = repo.split('/')

  // 2. rate budget
  // The REST (core) and GraphQL buckets are separate; the queue reads of the sweep and of the Queue gate spend GraphQL.
  const remaining = () => {
    try {
      const res = JSON.parse(client.read('rate_limit')).resources
      const [core, graphql] = [Number(res.core.remaining), Number(res.graphql.remaining)]
      return Number.isFinite(core) && Number.isFinite(graphql) ? { core, graphql } : null
    } catch {
      return null
    }
  }
  const budget = remaining()
  if (budget === null) return abort('unreadable', 'the API rate budget could not be read')
  if (budget.core < START_RATE_FLOOR) return abort('quota', `${budget.core} API calls left (< ${START_RATE_FLOOR})`)
  if (budget.graphql < START_GRAPHQL_FLOOR) return abort('quota', `${budget.graphql} GraphQL points left (< ${START_GRAPHQL_FLOOR})`)
  // Every follower's sweeper starts from the same balance: scale the floor by the live groups BEFORE any core-spending discovery read
  // (the queue read is GraphQL, no core calls). A sweeper that finds nothing to cancel has spent its share all the same.
  const counted = readQueueEntries({ graphql: client.graphql, repo, defaultBranch })
  if (!counted.ok) return abort('unreadable', counted.reason)
  // A sweeper whose own group was already replaced exits here, before it spends any core call on discovery (the later anchor check stays:
  // the queue can move during discovery).
  const early = findAnchor({ entries: counted.entries, own, ownSha, defaultBranch })
  if (!early.ok) {
    c.selfSuperseded = true
    return abort('self-superseded', early.reason)
  }
  const startSweepers = Math.max(counted.entries.filter((e) => e.headCommit !== null).length, 1)
  const startNeed = Math.max(START_RATE_FLOOR, DISCOVERY_CALLS * startSweepers + GATE_RATE_RESERVE)
  if (budget.core < startNeed) return abort('quota', `${budget.core} API calls left, ${startNeed} needed for the discovery of ${startSweepers} live group(s) plus the Queue gate reserve`)

  // own run (age bound, sha-recurrence warning)
  let ownRun
  try {
    ownRun = client.readJson(`repos/${repo}/actions/runs/${ownRunId}`)
  } catch (err) {
    return abort('unreadable', `its own run could not be read (${firstLine(err)})`)
  }
  const ownCreated = epochSeconds(ownRun?.created_at)
  if (ownCreated === null || String(ownRun?.head_sha ?? '').toLowerCase() !== ownSha) return abort('unreadable', 'its own run does not carry its own sha')

  // 3. list runs BEFORE any queue read (a successor listed later is excluded by the self-liveness gate, not by order)
  const listed = listRuns(client)
  if (!listed.ok) return abort('unreadable', listed.reason)
  c.listed = listed.runs.length

  // 4. queue read + anchor
  const readQueue = () => {
    const got = readQueueEntries({ graphql: client.graphql, repo, defaultBranch })
    if (!got.ok) return { ok: false, reason: got.reason }
    const tips = readTips(client, defaultBranch)
    if (tips === null) return { ok: false, reason: 'the queue refs could not be read' }
    return { ok: true, entries: got.entries, tips }
  }
  const queue = readQueue()
  if (!queue.ok) return abort('unreadable', queue.reason)
  const anchor = findAnchor({ entries: queue.entries, own, ownSha, defaultBranch })
  if (!anchor.ok) {
    c.selfSuperseded = true
    return abort('self-superseded', anchor.reason)
  }
  if (!queue.tips.some((t) => t.name === own.name && t.sha === ownSha)) {
    c.selfSuperseded = true
    return abort('self-superseded', 'its own queue ref is not a live tip at its own sha')
  }
  const pin = { id: anchor.entry.id, head: anchor.entry.head }
  const enqueuedAt = readEnqueuedAt(client, { owner, name, defaultBranch, entryId: pin.id })

  // sha recurrence (a cancelled group sha can come back: group commits are deterministic)
  try {
    const checks = client.readJson(`repos/${repo}/commits/${ownSha}/check-runs?per_page=100&filter=all&status=completed`)
    const old = (checks?.check_runs ?? []).filter((r) => REQUIRED_CHECK_NAMES.includes(r?.name) && r?.status === 'completed' && (epochSeconds(r.completed_at) ?? Infinity) < ownCreated)
    if (old.length > 0) warn(`this group's sha ${ownSha.slice(0, 7)} already has completed required checks (${old.map((r) => r.name).join(', ')}) older than this run: a cancelled group sha recurred`)
  } catch {
    // an unreadable recurrence check only loses a warning
  }

  // 5. classify (live controls first), then candidates
  const candidates = new Map() // sha -> runs
  for (const r of listed.runs) {
    const sha = String(r.head_sha ?? '')
    if (r.event !== undefined && r.event !== 'merge_group') {
      c.ineligible++
      continue
    }
    if (SHA40.test(sha)) {
      const live = liveControl({ sha, ownSha, entries: queue.entries, tips: queue.tips })
      if (live) {
        c.keptLive[live === 'kept-live:own' ? 'own' : live === 'kept-live:other-pr' ? 'otherPr' : 'inQueue']++
        log(`${live} run ${r.id} (${r.name ?? '?'}, ${sha.slice(0, 7)})`)
        continue
      }
    }
    const ref = r.head_branch === null || r.head_branch === undefined ? null : canonicalQueueRef(String(r.head_branch), defaultBranch)
    if (!ref || !SHA40.test(sha) || !Number.isInteger(r.run_attempt) || r.run_attempt < 1 || !ACTIVE_STATUSES.includes(r.status)) {
      c.ineligible++
      continue
    }
    if (ref.pr !== own.pr) {
      c.otherPrRuns++
      continue
    }
    if (r.id === ownRunId) continue
    const created = epochSeconds(r.created_at)
    if (created === null || created >= ownCreated) {
      c.skippedUnproven++
      c.rules.age = (c.rules.age ?? 0) + 1
      log(`skipped-unproven run ${r.id}: created at or after this sweeper's run (extra bound)`)
      continue
    }
    c.candidates++
    if (!candidates.has(sha)) candidates.set(sha, [])
    candidates.get(sha).push({ id: r.id, attempt: r.run_attempt, branch: r.head_branch, name: r.name ?? '?', created })
  }
  c.candidateShas = candidates.size
  if (candidates.size === 0) {
    log('no older group of this PR is running: nothing to sweep')
    return result()
  }

  // The listing and queue reads are spent. Every follower's sweeper reads the same balance and spends about as much again on the proofs:
  // keep the Queue gate's reserve for all the live groups BEFORE any proof read (the cancel-time check below cannot recover these calls).
  const sweepersNow = Math.max(queue.entries.filter((e) => e.headCommit !== null).length, 1)
  const discoveryNeed = (client.stats.calls + candidates.size * PROOF_CALLS) * sweepersNow + GATE_RATE_RESERVE
  if (pastDeadline()) return abort('deadline', 'the deadline passed before the proofs')
  const discoveryLeft = remaining()
  if (discoveryLeft === null) return pastDeadline() ? abort('deadline', 'the deadline passed before the proofs') : abort('unreadable', 'the API rate budget could not be re-read before the proofs')
  if (discoveryLeft.core < discoveryNeed) return abort('quota', `${discoveryLeft.core} API calls left, ${discoveryNeed} needed for the proofs of ${sweepersNow} live group(s) plus the Queue gate reserve`)

  // 6. proofs
  const timeline = readTimeline(client, { owner, name, pr: own.pr })
  if (!timeline.ok) {
    if (pastDeadline()) c.aborted = 'deadline: the timeline was not read'
    else {
      c.unreadable++
      warn(`queue sweep: ${timeline.reason}`)
    }
  }
  const skip = (sha, rule, why, unreadable = false) => {
    c.skippedUnproven++
    c.rules[rule] = (c.rules[rule] ?? 0) + 1
    if (unreadable) {
      if (pastDeadline()) c.aborted = c.aborted ?? 'deadline: proofs not finished'
      else c.unreadable++
    }
    log(`skipped-unproven ${sha.slice(0, 7)} (${rule}): ${why}`)
    return { ok: false, rule, why }
  }
  const prove = (sha) => {
    if (queue.entries.some((e) => e.headCommit === sha) || queue.tips.some((t) => t.sha === sha)) return skip(sha, 'P1', 'a live entry or queue ref carries this sha')
    if (!timeline.ok) return skip(sha, 'P3', timeline.reason)
    if (!timeline.newestIsAdded || timeline.addedAt === null) return skip(sha, 'P3', 'the PR was removed from the queue after its newest add')
    // The timeline must be about THIS entry: its newest add equals the live entry's own enqueue time. A timeline read that lags a
    // remove + re-add ends at the previous entry's add, and P5 would then prove the group against the dead entry.
    if (enqueuedAt === null) return skip(sha, 'P3', "the live entry's enqueue time could not be read", true)
    if (enqueuedAt !== timeline.addedAt) return skip(sha, 'P3', `the timeline's newest add (${timeline.addedAt}) is not the live entry's enqueue time (${enqueuedAt})`)
    if (timeline.removals.some((r) => r.before === sha)) return skip(sha, 'P4', 'this is the group a removal event names (the failed group)')
    let committed
    try {
      committed = epochSeconds(client.read(`repos/${repo}/commits/${sha}`, '.commit.committer.date').trim())
    } catch (err) {
      return skip(sha, 'P5', `the group commit could not be read (${firstLine(err)})`, true)
    }
    if (committed === null || committed !== timeline.addedAt) return skip(sha, 'P5', `its committer date is not the live entry's add time (${committed} vs ${timeline.addedAt})`)
    const cmp = compareToDefault({ read: client.read, repo, defaultBranch, sha })
    if (cmp === 'unknown') return skip(sha, 'P2', 'the compare to the default branch could not be read', true)
    if (cmp === 'on-default') return skip(sha, 'P2', 'the sha is on the default branch (protected)')
    return { ok: true }
  }
  const order = [...candidates.entries()].sort((a, b) => Math.min(...a[1].map((r) => r.created)) - Math.min(...b[1].map((r) => r.created)))
  const proven = []
  for (const [sha, runs] of order) {
    if (pastDeadline()) {
      c.aborted = 'deadline: proofs not finished'
      break
    }
    if (prove(sha).ok) proven.push({ sha, runs: runs.slice(0, RUN_CAP) })
  }

  // 7. act (dry: the same reads, stop before the POST)
  const acting = []
  for (const p of proven) {
    if (mode === 'dry') p.beyond = acting.length >= limit // reported as beyond-limit, never as would-cancel (the target can still be in it)
    if (mode === 'on' && acting.length >= limit) {
      c.beyondLimit += p.runs.length
      log(`beyond-limit ${p.sha.slice(0, 7)} (${p.runs.length} run(s)): limit ${limit}`)
      continue
    }
    acting.push(p)
  }
  let runCount = 0
  for (const p of acting) {
    p.runs = p.runs.slice(0, Math.max(RUN_CAP - runCount, 0))
    runCount += p.runs.length
  }
  if (runCount > 0) {
    // An ejection rebuilds every follower at once and each of their sweepers reads the same balance: budget for all the live groups.
    const sweepers = Math.max(queue.entries.filter((e) => e.headCommit !== null).length, 1)
    const need = (runCount * CALLS_PER_RUN + acting.length * POLL_MAX + 5) * sweepers + GATE_RATE_RESERVE
    const needGraphql = (runCount + 3) * sweepers + GATE_GRAPHQL_RESERVE
    if (pastDeadline()) return abort('deadline', 'the deadline passed before the cancels')
    const left = remaining()
    if (left === null) return pastDeadline() ? abort('deadline', 'the deadline passed before the cancels') : abort('unreadable', 'the API rate budget could not be re-read before the cancels')
    if (left.core < need) return abort('quota', `${left.core} API calls left, ${need} needed for ${runCount} run(s) x ${sweepers} live group(s) plus the Queue gate reserve`)
    if (left.graphql < needGraphql) return abort('quota', `${left.graphql} GraphQL points left, ${needGraphql} needed`)
  }

  const accepted = [] // { id, attempt, sha }
  let stop = false
  for (const p of acting) {
    for (const run of p.runs) {
      if (stop) break
      if (pastDeadline()) {
        c.aborted = c.aborted ?? 'deadline: cancels not finished'
        stop = true
        break
      }
      const verdict = revalidate({ client, run, sha: p.sha, own, ownSha, defaultBranch, pin, repo })
      if (verdict.kind === 'self-superseded') {
        c.selfSuperseded = true
        log(`self-superseded: ${verdict.why}. No further cancel.`)
        stop = true
        break
      }
      if (verdict.kind === 'completed') {
        c.completedBeforePost++
        log(`completed-before-post run ${run.id} (${run.name}): already finished`)
        continue
      }
      if (verdict.kind === 'unreadable') {
        if (pastDeadline()) {
          c.aborted = c.aborted ?? 'deadline: cancels not finished'
          log(`deadline reached during the revalidation of run ${run.id} (${verdict.why}): no further cancel`)
          stop = true
          break
        }
        c.unreadable++
        warn(`queue sweep: revalidation of run ${run.id} could not read (${verdict.why})`)
        continue
      }
      if (verdict.kind === 'skip') {
        c.skippedUnproven++
        c.rules[verdict.rule] = (c.rules[verdict.rule] ?? 0) + 1
        log(`skipped-unproven run ${run.id} (${verdict.rule}): ${verdict.why}`)
        continue
      }
      const isTarget = target !== null && target.runId === run.id && target.attempt === run.attempt
      const line = `${run.id}:${run.attempt} (${run.name}, ${p.sha.slice(0, 7)})`
      if (mode === 'dry' && !isTarget) {
        if (p.beyond) {
          c.beyondLimit++
          log(`beyond-limit ${line}: \`on\` would act on ${limit} group(s) per sweep`)
        } else {
          c.wouldCancel++
          log(`would-cancel ${line}`)
        }
        continue
      }
      if (DEADLINE_MS - (now() - started) < MIN_POST_MS) {
        c.aborted = c.aborted ?? 'deadline: cancels not finished'
        stop = true
        break
      }
      try {
        client.post(`repos/${repo}/actions/runs/${run.id}/cancel`)
        c.cancelAccepted++
        accepted.push({ id: run.id, attempt: run.attempt, sha: p.sha })
        log(`cancel-accepted ${line}`)
      } catch (err) {
        if (pastDeadline()) {
          // the deadline killed the POST: whether it landed is unknown, which is not a refusal
          c.aborted = c.aborted ?? 'deadline: cancels not finished'
          log(`cancel-unknown ${line}: the deadline ended the request`)
          stop = true
          break
        }
        let again = null
        try {
          again = client.readJson(`repos/${repo}/actions/runs/${run.id}`)
        } catch {
          again = null
        }
        if (again && again.status === 'completed') {
          c.completedBeforePost++
          log(`completed-before-post ${line}: the cancel was refused because the run had just finished`)
        } else {
          c.cancelRefused++
          warn(`queue sweep: cancel of ${line} was refused (${firstLine(err)})`)
        }
      }
    }
  }
  if (target !== null && !acting.some((p) => p.runs.some((r) => r.id === target.runId && r.attempt === target.attempt))) {
    log(`target ${target.runId}:${target.attempt} is not among this sweeper's eligible runs: nothing cancelled for it`)
  }

  // 8. confirm (one runs?head_sha= list per sha per poll)
  let pending = [...accepted]
  for (let poll = 0; pending.length > 0 && poll < POLL_MAX; poll++) {
    if (pastDeadline()) break
    await sleep(POLL_INTERVAL_MS)
    const next = []
    const bySha = new Map()
    for (const a of pending) bySha.set(a.sha, [...(bySha.get(a.sha) ?? []), a])
    for (const [sha, group] of bySha) {
      if (pastDeadline()) {
        next.push(...group)
        continue
      }
      let rows = null
      try {
        rows = client.readJson(`repos/${repo}/actions/runs?head_sha=${sha}&event=merge_group&per_page=100`)?.workflow_runs ?? null
      } catch {
        rows = null
      }
      for (const a of group) {
        const row = Array.isArray(rows) ? rows.find((r) => r.id === a.id) : null
        if (row && row.status === 'completed' && row.run_attempt === a.attempt) {
          if (row.conclusion === 'cancelled') c.cancelConfirmed++
          else {
            c.terminalNotCancelled++
            log(`run ${a.id} ended ${row.conclusion} (it finished before the cancel took effect)`)
          }
        } else next.push(a)
      }
    }
    pending = next
  }
  c.cancelPendingAtDeadline = pending.length
  if (pending.length > 0) log(`cancel-pending-at-deadline: ${pending.map((a) => `${a.id}:${a.attempt}`).join(', ')} (requested, not confirmed)`)
  return result()
}

/**
 * The last look before one cancel. Order: the run, the live tips, the queue entries, then the own ref read directly (nearest the POST).
 * @returns {{ kind: 'ok' } | { kind: 'completed' | 'unreadable' | 'self-superseded', why?: string } | { kind: 'skip', rule: string, why: string }}
 */
export function revalidate({ client, run, sha, own, ownSha, defaultBranch, pin, repo }) {
  let live
  try {
    live = client.readJson(`repos/${repo}/actions/runs/${run.id}`)
  } catch (err) {
    return { kind: 'unreadable', why: firstLine(err) }
  }
  if (live.run_attempt !== run.attempt) return { kind: 'skip', rule: 'run', why: `the run is on attempt ${live.run_attempt}, not ${run.attempt}` }
  if (String(live.head_sha ?? '').toLowerCase() !== sha || live.head_branch !== run.branch) return { kind: 'skip', rule: 'run', why: 'the run changed sha or branch' }
  if (live.status === 'completed') return { kind: 'completed' }
  if (!ACTIVE_STATUSES.includes(live.status)) return { kind: 'skip', rule: 'run', why: `the run is ${live.status}` }

  const tips = readTips(client, defaultBranch)
  if (tips === null) return { kind: 'unreadable', why: 'the queue refs could not be read' }
  const got = readQueueEntries({ graphql: client.graphql, repo, defaultBranch })
  if (!got.ok) return { kind: 'unreadable', why: got.reason }
  const anchor = findAnchor({ entries: got.entries, own, ownSha, defaultBranch, pin })
  if (!anchor.ok) return { kind: 'self-superseded', why: anchor.reason }
  if (got.entries.some((e) => e.headCommit === sha) || tips.some((t) => t.sha === sha)) return { kind: 'skip', rule: 'P1', why: 'a live entry or queue ref now carries this sha' }

  let ref
  try {
    ref = client.readJson(`repos/${repo}/git/ref/heads/${own.name}`)
  } catch (err) {
    return /404|Not Found/i.test(String(err?.message)) ? { kind: 'self-superseded', why: 'its own queue ref is gone' } : { kind: 'unreadable', why: `its own ref could not be read (${firstLine(err)})` }
  }
  if (String(ref?.object?.sha ?? '').toLowerCase() !== ownSha) return { kind: 'self-superseded', why: 'its own queue ref moved to another sha' }
  return { kind: 'ok' }
}

/** The counts as the summary prints them (separate numbers; a broken sweeper must not look like a quiet queue). */
export function summaryLines(c, mode) {
  return [
    `### Queue sweep (${mode})`,
    `- runs listed: ${c.listed}; candidates (runs of this PR's older groups): ${c.candidates} in ${c.candidateShas} group(s)`,
    `- kept live: own ${c.keptLive.own}, other PR ${c.keptLive.otherPr}, in queue ${c.keptLive.inQueue}; ineligible ${c.ineligible}; other PRs' runs ${c.otherPrRuns}`,
    `- skipped-unproven: ${c.skippedUnproven}${Object.keys(c.rules).length ? ` (${Object.entries(c.rules).map(([k, v]) => `${k}: ${v}`).join(', ')})` : ''}; unreadable: ${c.unreadable}`,
    `- would-cancel: ${c.wouldCancel}; beyond-limit: ${c.beyondLimit}; self-superseded: ${c.selfSuperseded ? 'yes' : 'no'}`,
    `- completed-before-post: ${c.completedBeforePost}; cancel-accepted: ${c.cancelAccepted}; cancel-confirmed: ${c.cancelConfirmed}; terminal-not-cancelled: ${c.terminalNotCancelled}; cancel-pending-at-deadline: ${c.cancelPendingAtDeadline}; cancel-refused: ${c.cancelRefused}`,
    ...(c.aborted ? [`- aborted: ${c.aborted}`] : []),
  ]
}

async function main(env = process.env) {
  const summary = env.GITHUB_STEP_SUMMARY
  const log = (line) => {
    console.log(line)
    if (summary) {
      try {
        appendFileSync(summary, `${line}\n`)
      } catch {
        // the summary is a convenience
      }
    }
  }
  const out = await runSweep({ env, log })
  for (const line of out.mode === 'off' ? [] : summaryLines(out.counters, out.mode)) log(line)
  if (out.counters.unreadable > 0 || out.counters.cancelRefused > 0) log(`::warning::queue sweep: unreadable ${out.counters.unreadable}, cancel-refused ${out.counters.cancelRefused}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    // exit 0 on purpose: the step is continue-on-error and a broken sweeper must not redden the live group
    console.error(`queue-sweep: ${err?.message ?? err}`)
    process.exit(0)
  })
}
