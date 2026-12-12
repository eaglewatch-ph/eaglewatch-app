// scripts/lib/ci-runner.mjs — logic behind `npm run ci:runner`.
// Spec: docs/superpowers/specs/2026-10-08-ci-managed-runners-design.md §5.4; runbook:
// .github/workflows/README.md → Runners. `gh` is injected (scripts/lib/merge-gate.mjs
// execGh shape) so this is tested without the network.
//
//   status                          each group's label, or hosted
//   set <group|all> <label>         validated against LABEL_RE
//   hosted <group|all> [--requeue] [--dry-run]
//       delete the variable(s); --requeue cancels runs whose jobs are QUEUED on a
//       ubicloud-* label and re-runs their failed/cancelled jobs on the group's hosted label. Only queued jobs
//       of the SELECTED groups count (a queue-gate run waiting solely on E2E is left alone by `hosted db`).
//       A merge_group run is cancelled only (frees the merge queue); its PR must be queued again.
//       This manual rescue cancels EVERYTHING stuck, merge-queue runs included. Before running it during an outage, add the
//       `ci-allowance:hold` label to an open issue: without a hold, ci:allowance moves the group back to Ubicloud at its next check.
//       The scan covers each group's `workflows` (runner-groups.mjs): routed jobs that run as reusable
//       calls (merge-queue replay/E2E under queue-gate.yml) are listed under the CALLER's name.
import { RUNNER_GROUPS, LABEL_RE, hostedLabel, groupOfJobName } from './runner-groups.mjs'

const MIN_API_BUDGET = 500
// Bounds of the manual rescue (MAX_RUNS x CANCEL_POLLS x CANCEL_POLL_MS = 20 minutes of polling at most).
export const MAX_RUNS = 20
export const CANCEL_POLLS = 12
export const CANCEL_POLL_MS = 5_000

/**
 * A merge_group run's head branch is `gh-readonly-queue/<base>/pr-<number>-<sha>`; the owner needs the PR, not the run id.
 * Falls back to the run id when the branch does not match.
 */
export function mergeQueueRunLabel(id, headBranch) {
  const m = /^gh-readonly-queue\/.+\/pr-(\d+)-[0-9a-f]+$/.exec(String(headBranch ?? ''))
  return m ? `PR #${m[1]} (run ${id})` : `run ${id}`
}

function groupsFor(arg) {
  if (arg === 'all') return Object.keys(RUNNER_GROUPS)
  const g = String(arg ?? '').toUpperCase()
  return RUNNER_GROUPS[g] ? [g] : null
}

/**
 * Cancels runs whose jobs sit QUEUED on a `ubicloud-*` label and re-runs them (a re-run reads the
 * runner variables as they are NOW). It cancels everything stuck (the manual outage rescue), merge-queue runs included.
 * @returns {Promise<{ code: 0 | 1, mergeQueueCancelled: number[], mergeQueueLabels: string[] }>} `mergeQueueCancelled`: merge_group runs
 *   that were cancelled but NOT re-run (their PRs must be put back in the merge queue); `mergeQueueLabels`: the same
 *   runs as "PR #n (run id)" (or "run id" when the PR is unknown), for notices
 */
export async function requeueStuck({ groups, dry = false, gh, sleep, io = console }) {
  const rl = gh(['api', 'rate_limit', '--jq', '.resources.core.remaining'])
  const remaining = Number(rl.out)
  if (!rl.ok || !(remaining >= MIN_API_BUDGET)) {
    io.error(`rate limit: ${rl.ok ? remaining : 'unreadable'} calls left (< ${MIN_API_BUDGET}) — not scanning; the budget is shared by every session`)
    return { code: 1, mergeQueueCancelled: [], mergeQueueLabels: [] }
  }
  const workflows = [...new Set(groups.flatMap((g) => RUNNER_GROUPS[g].workflows))]
  // The same run can be listed under two workflows (and as queued, then in_progress): handle it once.
  const seen = new Set()
  const stuck = []
  const mergeQueue = new Map() // stuck runs triggered by merge_group (id -> label): cancel only
  const everyGroup = groups.length === Object.keys(RUNNER_GROUPS).length
  for (const wf of workflows) {
    for (const status of ['queued', 'in_progress']) {
      const res = gh(['run', 'list', '--workflow', wf, '--status', status, '--limit', '50', '--json', 'databaseId,event,headBranch'])
      if (!res.ok) { io.error(`${wf}: ${res.err}`); return { code: 1, mergeQueueCancelled: [], mergeQueueLabels: [] } }
      // a workflow listed by exactly one selected group (checks.yml, e2e.yml…) owns all its routed jobs
      const owners = Object.keys(RUNNER_GROUPS).filter((g) => RUNNER_GROUPS[g].workflows.includes(wf))
      for (const { databaseId, event, headBranch } of JSON.parse(res.out)) {
        if (seen.has(databaseId)) continue
        seen.add(databaseId)
        const jr = gh(['api', `repos/{owner}/{repo}/actions/runs/${databaseId}/jobs?per_page=100`])
        if (!jr.ok) { io.error(`run ${databaseId}: ${jr.err}`); return { code: 1, mergeQueueCancelled: [], mergeQueueLabels: [] } }
        const queued = JSON.parse(jr.out).jobs.filter((j) => j.status === 'queued' && (j.labels ?? []).some((l) => l.startsWith('ubicloud-')))
        // Which group does each queued Ubicloud job belong to? Own-workflow jobs: the workflow's only owner.
        // Shared workflows (queue-gate.yml): by job name. Unknown: counted only when every group is selected.
        const mine = []
        const unknown = []
        for (const j of queued) {
          const g = owners.length === 1 ? owners[0] : groupOfJobName(j.name)
          if (g ? groups.includes(g) : everyGroup) mine.push(j)
          else if (!g) unknown.push(j.name ?? `#${j.id}`)
        }
        const waiting = mine.length > 0
        if (!waiting && unknown.length) io.log(`run ${databaseId} (${wf}): queued Ubicloud job(s) not attributable to ${groups.join('/')} (${unknown.join(', ')}) — left alone`)
        const label = event === 'merge_group' ? mergeQueueRunLabel(databaseId, headBranch) : `run ${databaseId}`
        if (waiting) {
          stuck.push(databaseId)
          if (event === 'merge_group') mergeQueue.set(databaseId, label)
        }
      }
    }
  }
  const batch = stuck.slice(0, MAX_RUNS)
  // Only a run whose re-run was accepted counts as recovered; a failed re-run leaves a
  // cancelled check behind, so the command must not report success (Codex review 2026-10-09).
  const failed = []
  const mqCancelled = []
  const mqLabels = []
  let finishedOnOwn = 0 // merge-queue runs that completed before the cancel: nothing was recovered
  for (const id of batch) {
    if (dry) { io.log(mergeQueue.has(id) ? `would cancel ${mergeQueue.get(id)} (merge queue: no re-run, its PR must be queued again)` : `would cancel + re-run run ${id}`); continue }
    const cancel = gh(['run', 'cancel', String(id)])
    if (mergeQueue.has(id)) {
      // No re-run follows to expose a refused cancel, so check it here: a refused id is a failure, never "cancelled".
      if (!cancel.ok) {
        // gh also exits non-zero when the run already completed (409 "Cannot cancel a workflow run that is completed"):
        // that is neither our failure nor our cancel. Only a still-live (or unreadable) run is a failure.
        const v = gh(['run', 'view', String(id), '--json', 'status'])
        if (v.ok && JSON.parse(v.out).status === 'completed') {
          io.log(`${mergeQueue.get(id)}: merge-queue run finished on its own (cancel refused: ${(cancel.err ?? '').trim() || 'gh run cancel failed'}) — not cancelled by this command; its PR may or may not still be in the merge queue, check it`)
          finishedOnOwn++
          continue
        }
        failed.push(id)
        io.error(`${mergeQueue.get(id)}: merge-queue run NOT cancelled — ${(cancel.err ?? '').trim() || 'gh run cancel failed'} — cancel it by hand: gh run cancel ${id}`)
        continue
      }
      // Cancelling fails the required gate, which takes the PR out of the merge queue; a re-run would test a group
      // that can no longer merge. Free the queue and leave the re-queueing to the owner.
      mqCancelled.push(id)
      mqLabels.push(mergeQueue.get(id))
      io.log(`${mergeQueue.get(id)}: merge-queue run cancelled (not re-run)`)
      continue
    }
    for (let i = 0; i < CANCEL_POLLS; i++) {
      const v = gh(['run', 'view', String(id), '--json', 'status'])
      if (v.ok && JSON.parse(v.out).status === 'completed') break
      await sleep(CANCEL_POLL_MS)
    }
    // --failed re-runs failed AND cancelled jobs; if gh refuses (e.g. it does not count a
    // never-started cancelled job), fall back to re-running the whole run.
    let rr = gh(['run', 'rerun', String(id), '--failed'])
    if (!rr.ok) {
      io.log(`run ${id}: rerun --failed refused (${(rr.err ?? '').trim()}) — re-running the whole run`)
      rr = gh(['run', 'rerun', String(id)])
    }
    if (rr.ok) io.log(`run ${id}: cancelled + re-run on the hosted label(s) (${[...new Set(groups.map(hostedLabel))].join(', ')})`)
    else {
      failed.push(id)
      io.error(`run ${id}: cancelled, re-run FAILED — ${rr.err} — re-run it by hand: gh run rerun ${id}`)
    }
  }
  if (stuck.length > MAX_RUNS) {
    io.error(`stopped after ${MAX_RUNS}; ${stuck.length - MAX_RUNS} more stuck: ${stuck.slice(MAX_RUNS).join(', ')} — re-run the command`)
    return { code: 1, mergeQueueCancelled: mqCancelled, mergeQueueLabels: mqLabels }
  }
  if (dry) {
    io.log(`${batch.length} stuck run(s) found.`)
    return { code: 0, mergeQueueCancelled: [], mergeQueueLabels: [] }
  }
  const rerunnable = batch.length - mqCancelled.length - finishedOnOwn // runs still owed a recovery (re-run, or a merge-queue cancel)
  if (mqCancelled.length) io.log(`${mqCancelled.length} merge-queue run(s) cancelled (${mqLabels.join(', ')}) — put their PRs back in the merge queue (npm run merge, or the owner's merge); they were not re-run.`)
  if (failed.length) {
    io.error(`${rerunnable - failed.length} of ${rerunnable} stuck run(s) moved to hosted; recovery FAILED (re-run, or cancel of a merge-queue run) for: ${failed.join(', ')}`)
    return { code: 1, mergeQueueCancelled: mqCancelled, mergeQueueLabels: mqLabels }
  }
  if (rerunnable || (!mqCancelled.length && !finishedOnOwn)) io.log(`${rerunnable} stuck run(s) moved to hosted.`)
  return { code: 0, mergeQueueCancelled: mqCancelled, mergeQueueLabels: mqLabels }
}

/**
 * @typedef {{ log: (...a: unknown[]) => void, error: (...a: unknown[]) => void }} CiRunnerIo
 * @param {{
 *   argv: string[],
 *   gh: (args: string[]) => { ok: boolean, code: number, out: string, err?: string },
 *   sleep: (ms: number) => Promise<void>,
 *   io?: CiRunnerIo,
 * }} opts
 * @returns {Promise<{ code: 0 | 1 | 2, mergeQueueCancelled?: number[], mergeQueueLabels?: string[] }>} the requeue fields only for `hosted --requeue`
 */
export async function runCiRunner({ argv, gh, sleep, io = console }) {
  const [cmd, target, ...rest] = argv
  const flags = new Set(rest.filter((a) => a.startsWith('--')))
  const usage = () => { io.error('usage: ci:runner status | set <group|all> <label> | hosted <group|all> [--requeue] [--dry-run]'); return { code: 2 } }

  if (cmd === 'status') {
    const res = gh(['variable', 'list', '--json', 'name,value'])
    if (!res.ok) { io.error(`could not read variables: ${res.err}`); return { code: 1 } }
    const vars = new Map(JSON.parse(res.out).map((v) => [v.name, v.value]))
    for (const [g, def] of Object.entries(RUNNER_GROUPS)) io.log(`${g.padEnd(8)} ${vars.get(def.variable) || `hosted (${hostedLabel(g)})`}`)
    return { code: 0 }
  }

  const groups = groupsFor(target)
  if (!groups) { io.error(`unknown group '${target}' — one of ${Object.keys(RUNNER_GROUPS).join(', ')}, or all`); return usage() }

  if (cmd === 'set') {
    const label = rest.find((a) => !a.startsWith('--')) ?? argv[2]
    if (!LABEL_RE.test(String(label ?? ''))) {
      io.error(`refusing label ${JSON.stringify(label)} — must match ${LABEL_RE} (a bad label leaves jobs queued for 24 h)`)
      return { code: 2 }
    }
    for (const g of groups) {
      const res = gh(['variable', 'set', RUNNER_GROUPS[g].variable, '--body', label])
      if (!res.ok) { io.error(`${g}: ${res.err}`); return { code: 1 } }
      io.log(`${g} → ${label}`)
    }
    return { code: 0 }
  }

  if (cmd === 'hosted') {
    const dry = flags.has('--dry-run')
    for (const g of groups) {
      if (dry) { io.log(`would delete ${RUNNER_GROUPS[g].variable}`); continue }
      const res = gh(['variable', 'delete', RUNNER_GROUPS[g].variable])
      if (res.ok) io.log(`${g} → hosted (${hostedLabel(g)})`)
      else if (/not found/i.test(res.err ?? '')) io.log(`${g} already hosted`)
      else { io.error(`${g}: ${res.err}`); return { code: 1 } }
    }
    if (!dry) io.log('note: without an open ci-allowance:hold issue, ci:allowance moves the group(s) back to Ubicloud at its next check (README, Outage runbook)')
    if (!flags.has('--requeue')) return { code: 0 }
    return requeueStuck({ groups, dry, gh, sleep, io })
  }
  return usage()
}
