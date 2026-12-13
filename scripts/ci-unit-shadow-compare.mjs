#!/usr/bin/env node
// Nightly comparer of the affected-unit SHADOW phase (.github/workflows/ci-unit-shadow.yml): pairs the plan of every recent pull_request run
// of checks.yml with the SAME run attempt's full Vitest results and reports misses, inconclusive pairs, the selected fraction and the fallback
// rate per plannerVersion (a failed file that PASSED in a later attempt of the same run is a `flaky`, not a miss). The rules and the why are in scripts/lib/ci-unit-shadow.mjs.
//
//   node scripts/ci-unit-shadow-compare.mjs [--repo owner/name] [--days 14] [--previous report.json] [--out unit-shadow-report.json] [--summary file]
//
// Read-only on GitHub (the runs list, the artifacts list, artifact downloads) and writes only its own report. `--previous` is the report of
// the last night: its pairs are kept (artifacts expire after 14 days, the bar needs >= 150 pairs), so the count accumulates; only a pair whose
// artifacts were listed but could not be read (`retry`) is fetched again. A results artifact of a shard beyond the expected count makes its pair
// inconclusive (its failures would go unread). Exits 0
// whenever it could write a report, 1 when it could not list the runs at all or `--previous` is unreadable (a red nightly then says the shadow
// is blind, or that it would have reset the accumulated pairs).

import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { SHARDS, buildReport, comparePair, mergePairs, reportMarkdown } from './lib/ci-unit-shadow.mjs'

export const PLAN_ARTIFACT = /^unit-plan-a(\d+)$/
export const RESULTS_ARTIFACT = /^unit-results-a(\d+)-shard-(\d+)$/

/**
 * Pair records for runs. `listArtifacts(runId)` -> [{ id, name, expired }] and `fetchJson(runId, artifact)` -> the parsed JSON file (it THROWS when a
 * listed artifact cannot be downloaded or parsed; a null is read the same way) are injected.
 * An attempt is judged when it has any plan/results artifact; a run with none at all is one not-applicable pair at its latest attempt. A listed
 * artifact that cannot be read makes the pair inconclusive with `retry: true` (a rate limit or an outage is transient and must not settle the
 * pair); an artifact that is simply absent on a finished attempt is final (nothing will appear later). A run whose listed artifacts are ALL expired
 * gets its not-applicable pair marked `artifactsExpired: true` (no evidence is left to read): mergePairs then keeps any previous pair of that run
 * instead of overwriting it. A run that never had artifacts is not marked.
 * @param {{ id: number, html_url?: string, created_at?: string, run_attempt?: number }[]} runs
 */
export async function collectPairs(runs, { listArtifacts, fetchJson, shardCount = SHARDS }) {
  const pairs = []
  for (const run of runs) {
    let arts
    try {
      arts = (await listArtifacts(run.id)) ?? []
    } catch {
      continue // cannot tell for this run now; the next night tries again (it is not in `previous`)
    }
    const attempts = new Map() // attempt -> { plan?: artifact, shards: { n: artifact } }
    for (const a of arts) {
      if (a.expired) continue
      const pm = PLAN_ARTIFACT.exec(a.name)
      const rm = RESULTS_ARTIFACT.exec(a.name)
      const attempt = Number((pm ?? rm)?.[1])
      if (!attempt) continue
      const entry = attempts.get(attempt) ?? { shards: {} }
      if (pm) entry.plan = a
      else entry.shards[Number(rm[2])] = a
      attempts.set(attempt, entry)
    }
    const artifactsExpired = attempts.size === 0 && arts.length > 0 && arts.every((a) => a.expired)
    if (attempts.size === 0) attempts.set(run.run_attempt ?? 1, { shards: {} })
    // Results of a LATER attempt of this run (the same head), fetched only when an earlier attempt shows a miss: a rerun that passes the file
    // proves the failure was a flake. A later artifact that cannot be read is NOT counted as unreadable: the miss stays (the pair's own evidence is
    // complete), and runsToFetch looks at every run holding a miss again each night, so the rerun is retried anyway.
    const laterCache = new Map()
    const laterShards = async (attempt) => {
      if (!laterCache.has(attempt)) {
        const shards = {}
        for (let s = 1; s <= shardCount; s++) {
          const artifact = attempts.get(attempt)?.shards[s]
          shards[s] = null
          if (!artifact) continue
          try {
            const json = await fetchJson(run.id, artifact)
            if (json !== null && json !== undefined) shards[s] = json
          } catch {
            // stays null: an unreadable later shard leaves the miss
          }
        }
        laterCache.set(attempt, { shards })
      }
      return laterCache.get(attempt)
    }
    for (const [attempt, entry] of attempts) {
      let unreadable = 0
      const get = async (artifact) => {
        if (!artifact) return null
        try {
          const json = await fetchJson(run.id, artifact)
          if (json !== null && json !== undefined) return json
        } catch {
          // falls through: unreadable
        }
        unreadable++
        return null
      }
      const plan = await get(entry.plan)
      const shards = {}
      for (let s = 1; s <= shardCount; s++) shards[s] = await get(entry.shards[s])
      let compared = comparePair({ plan, shards, runId: run.id, attempt, shardCount })
      if (compared.misses.length > 0) {
        const later = []
        for (const n of [...attempts.keys()].filter((k) => k > attempt).sort((a, b) => a - b)) {
          const l = await laterShards(n)
          later.push({ attempt: n, shards: l.shards })
        }
        if (later.length) compared = comparePair({ plan, shards, runId: run.id, attempt, later, shardCount })
      }
      // a results artifact of a shard outside 1..shardCount (a workflow with more shards than this comparer reads) is never opened: its failures would be
      // lost, so the pair cannot be complete. Final (not retried); the comparison's misses move to failedOutsidePlan so they stay listed for triage.
      const outOfRange = Object.keys(entry.shards).map(Number).filter((n) => n < 1 || n > shardCount).sort((a, b) => a - b)
      if (outOfRange.length && !unreadable) {
        compared = {
          ...compared,
          verdict: 'inconclusive',
          kind: null,
          reason: `results of shard ${outOfRange.join(', ')} exist, outside the expected ${shardCount} shards (the workflow has more shards than this comparer reads)`,
          misses: [],
          flaky: [],
          failedOutsidePlan: [...new Set([...compared.failedOutsidePlan, ...compared.misses, ...compared.flaky])].sort(),
        }
      }
      pairs.push({
        key: `${run.id}:${attempt}`,
        runId: run.id,
        attempt,
        url: run.html_url ? `${run.html_url}/attempts/${attempt}` : null,
        createdAt: run.created_at ?? null,
        ...(artifactsExpired ? { artifactsExpired: true } : {}),
        ...(unreadable
          ? { ...compared, verdict: 'inconclusive', kind: null, retry: true, reason: `${unreadable} listed artifact(s) could not be downloaded or parsed (retried tomorrow)`, misses: [], collectionFailures: [] }
          : compared),
      })
    }
  }
  return pairs
}

/**
 * The 90-day retention: the bar is reached within weeks, so old pairs only grow the file, EXCEPT a pair that holds a miss (a known miss of an
 * unchanged planner must not age out and let the bar read as met).
 * @template {{ createdAt?: string | null, misses?: string[] }} T
 * @param {T[]} pairs
 * @param {number} [now]
 * @returns {T[]}
 */
export function retainPairs(pairs, now = Date.now()) {
  const keep = new Date(now - 90 * 86400_000).toISOString()
  return pairs.filter((p) => !p.createdAt || p.createdAt >= keep || (p.misses?.length ?? 0) > 0)
}

/**
 * A run whose latest attempt is already settled is not fetched again (an earlier attempt was settled the night it was seen); only a pair whose
 * artifacts were listed but unreadable is retried (an absent artifact on a finished attempt can never change). A run stays eligible while ANY of
 * its pairs is flagged `retry`, even when its latest attempt is settled: an earlier attempt's unreadable pair is replaced by the fresh one.
 * @template {{ id: number | string, run_attempt?: number }} R
 * @param {R[]} runs
 * @param {{ key: string, runId?: number | string, retry?: boolean }[]} previous
 * @returns {R[]}
 */
export function runsToFetch(runs, previous) {
  const decided = new Set(previous.filter((p) => p.retry !== true).map((p) => p.key))
  const retrying = new Set(previous.filter((p) => p.retry === true).map((p) => String(p.runId)))
  // a run that holds a miss is looked at again every night: a rerun (a later attempt) that passes the file turns the miss into a flake
  for (const p of previous) if ((p.misses?.length ?? 0) > 0) retrying.add(String(p.runId))
  return runs.filter((r) => retrying.has(String(r.id)) || !decided.has(`${r.id}:${r.run_attempt ?? 1}`))
}

const defaultGh = (args) => {
  const r = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  return { status: r.error ? null : r.status, stdout: r.stdout ?? '' }
}

function flag(argv, name, fallback) {
  const i = argv.indexOf(name)
  return i === -1 ? fallback : argv[i + 1]
}

async function main(argv) {
  const repo = flag(argv, '--repo', process.env.GITHUB_REPOSITORY ?? '')
  const days = Number(flag(argv, '--days', '14'))
  const out = flag(argv, '--out', 'unit-shadow-report.json')
  const summary = flag(argv, '--summary', process.env.GITHUB_STEP_SUMMARY)
  const previousFile = flag(argv, '--previous')
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !Number.isFinite(days) || days < 1) {
    console.error('ci-unit-shadow-compare: --repo owner/name (or GITHUB_REPOSITORY) and a positive --days are required')
    process.exit(1)
  }
  // utc-today-ok: the date is GitHub's own UTC `created` filter for the runs list, not a Philippine calendar day
  const since = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10)
  const listed = defaultGh([
    'api', '--paginate',
    `repos/${repo}/actions/workflows/checks.yml/runs?event=pull_request&status=completed&created=%3E%3D${since}&per_page=100`,
    '--jq', '.workflow_runs[] | {id, html_url, created_at, run_attempt} | tojson',
  ])
  if (listed.status !== 0) {
    console.error('ci-unit-shadow-compare: could not list the checks.yml runs')
    process.exit(1)
  }
  let runs = listed.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l))

  let previous = []
  if (previousFile && existsSync(previousFile)) {
    try {
      previous = JSON.parse(readFileSync(previousFile, 'utf8')).pairList ?? []
    } catch {
      // carrying on would write a report without the older pairs and misses, and tomorrow would resume from it: fail, so the last good report stays the one to resume from
      console.error('ci-unit-shadow-compare: the previous report is unreadable; refusing to reset the accumulated pairs')
      process.exit(1)
    }
  }
  runs = runsToFetch(runs, previous)

  const work = mkdtempSync(join(tmpdir(), 'unit-shadow-'))
  try {
    const fresh = await collectPairs(runs, {
      listArtifacts: (runId) => {
        const r = defaultGh(['api', '--paginate', `repos/${repo}/actions/runs/${runId}/artifacts?per_page=100`, '--jq', '.artifacts[] | {id, name, expired} | tojson'])
        if (r.status !== 0) throw new Error(`artifacts of run ${runId} unreadable`)
        return r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l))
      },
      fetchJson: (runId, artifact) => {
        const dir = join(work, String(artifact.id))
        mkdirSync(dir, { recursive: true })
        const r = defaultGh(['run', 'download', String(runId), '--repo', repo, '--name', artifact.name, '--dir', dir])
        if (r.status !== 0) throw new Error(`artifact ${artifact.name} of run ${runId} could not be downloaded`)
        const file = readdirSync(dir).find((f) => f.endsWith('.json'))
        if (!file) throw new Error(`artifact ${artifact.name} of run ${runId} holds no JSON file`)
        return JSON.parse(readFileSync(join(dir, file), 'utf8')) // a parse error throws: unreadable
      },
    })
    const pairs = retainPairs(mergePairs(previous, fresh))
    const report = { ...buildReport(pairs, { windowDays: days }), pairList: pairs }
    writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`)
    const md = reportMarkdown(report)
    console.log(md)
    if (summary) appendFileSync(summary, `${md}\n`)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).then(
    () => process.exit(0),
    (err) => {
      console.error(`ci-unit-shadow-compare: ${err?.message ?? err}`)
      process.exit(1)
    },
  )
}
