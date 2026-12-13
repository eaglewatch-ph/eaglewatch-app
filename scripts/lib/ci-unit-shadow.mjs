// The comparison half of the SHADOW phase of "affected-only Vitest on PR pushes" (design Rev 2, F5). Pure; the I/O (listing runs,
// downloading artifacts) is scripts/ci-unit-shadow-compare.mjs.
//
// A PAIR is one run attempt of checks.yml on a pull_request: the plan the planner wrote for the tested merge commit (`unit-plan-a<N>`)
// and the Vitest JSON results of BOTH full shards of the SAME attempt (`unit-results-a<N>-shard-<S>`).
//   - MISS: the plan is `affected` and a test file that FAILED in the full run is not in the plan. This is the evidence against
//     switching affected mode on. A miss is a CANDIDATE: a flaky or already-red-on-main test also lands here, so each miss is listed with
//     its run link for a human to triage (a test failing on main too is not the planner's fault). EXCEPTION: when a LATER attempt of the same run
//     (same head sha) has a result row for that file and it passed, the failure was a flake: it is listed as FLAKY (count + run link), not a miss
//     and not a pass. A later attempt that is missing, unreadable, lacks the file, only skipped it or ran in a red shard with no failed row leaves the miss (the conservative default); ANY later attempt that readably passed it makes it flaky, even if a still later one fails it.
//   - INCONCLUSIVE: anything that stops the pair from being evidence: a plan or a shard's results missing (a cancelled or timed-out
//     shard uploads nothing), results that are not Vitest JSON, a plan that names another run attempt, or a COLLECTION FAILURE (a test
//     file that failed without running a test: a failed import says nothing about what the plan would have selected). Never a miss, never
//     counted toward the bar. Also inconclusive: a result set that does not cover the plan's whole test universe (a worker or setup failure can
//     leave the JSON short or empty), and a shard that was RED without one failed row (Vitest's JSON success flag counts failed rows only, so an
//     unhandled rejection or a crashed worker leaves every row 'passed'); the workflow writes each shard's own `Run unit tests` step outcome
//     into its JSON as `ciOutcome`, and a shard without it is inconclusive too. Collection failures outside an affected plan, failed files outside it in an inconclusive pair, and red shards
//     with no failed file (also those of the readable shards when another shard is missing or unusable) are listed with their run link (a miss candidate must not shrink to a count).
//   - NOT-APPLICABLE: no plan and no results at all (a docs-only PR skips the suite; a run from before the shadow existed).
// Complete pairs are reported as affected-candidate (the plan says `affected`: only these can show a miss) or full-fallback (the plan said
// `full`) SEPARATELY, per plannerVersion: a planner change restarts the count toward the activation bar of TARGET_PAIRS complete
// affected-candidate pairs with 0 misses on the final planner revision.

export const TARGET_PAIRS = 150
// Must equal the Vitest shard count of checks.yml (matrix, `--shard=…/N`, `--shards N`); scripts/__tests__/checks-ci-proof-config.test.ts pins it.
// 4 since 2026-12-12 (2 before): a run of the older workflow reads as "shard 3/4 missing", inconclusive, until its 14-day window passes.
export const SHARDS = 4

const posix = (p) => String(p).split('\\').join('/')

/** Longest common DIRECTORY prefix of absolute paths ('' when none). */
function commonDir(paths) {
  if (paths.length === 0) return ''
  const split = paths.map((p) => posix(p).split('/').slice(0, -1))
  const first = split[0]
  let n = first.length
  for (const s of split) {
    let i = 0
    while (i < n && i < s.length && s[i] === first[i]) i++
    n = i
  }
  return first.slice(0, n).join('/')
}

/** The repo root inside Vitest's absolute test paths: the workspace the planner recorded, else a plan test's suffix, else the common directory. */
function repoRoot(names, plan) {
  const ws = typeof plan?.meta?.workspace === 'string' ? posix(plan.meta.workspace).replace(/\/+$/, '') : ''
  if (ws && names.every((n) => posix(n).startsWith(`${ws}/`))) return ws
  for (const t of plan?.tests ?? []) {
    const hit = names.find((n) => posix(n).endsWith(`/${t}`))
    if (hit) return posix(hit).slice(0, posix(hit).length - t.length - 1)
  }
  return commonDir(names.map(posix))
}

/**
 * One shard's Vitest JSON (`--reporter=json`) -> per-file outcomes, or a reason string when it is not usable.
 * @returns {{ files: { name: string, failed: boolean, collectionFailure: boolean, executedPass: boolean, failedIds: string[], passedIds: string[], unpassedIds: string[] }[], ciOutcome: string | null } | string} ciOutcome: the shard's own
 *   `Run unit tests` step outcome as the workflow recorded it ('success' | 'failure'), null when absent
 */
export function parseVitestJson(input) {
  let json = input
  if (typeof input === 'string') {
    try {
      json = JSON.parse(input)
    } catch {
      return 'results are not JSON'
    }
  }
  if (!json || typeof json !== 'object' || !Array.isArray(json.testResults)) return 'results are not a Vitest JSON report (no testResults)'
  const files = []
  for (const r of json.testResults) {
    if (!r || typeof r.name !== 'string') return 'a result row has no file name'
    const asserts = Array.isArray(r.assertionResults) ? r.assertionResults : []
    const failedTest = asserts.some((a) => a?.status === 'failed')
    const failed = r.status === 'failed' || failedTest
    const executedPass = r.status === 'passed' && !failed && asserts.some((a) => a?.status === 'passed')
    // a test's identity inside its file: the full title, else ancestors + title
    const id = (a) => (typeof a?.fullName === 'string' ? a.fullName : [...(Array.isArray(a?.ancestorTitles) ? a.ancestorTitles : []), a?.title ?? ''].join(' '))
    files.push({
      name: r.name, failed, collectionFailure: r.status === 'failed' && asserts.length === 0, executedPass,
      failedIds: asserts.filter((a) => a?.status === 'failed').map(id), passedIds: asserts.filter((a) => a?.status === 'passed').map(id),
      unpassedIds: asserts.filter((a) => a?.status !== 'passed').map(id),
    })
  }
  return { files, ciOutcome: typeof json.ciOutcome === 'string' ? json.ciOutcome : null }
}

/**
 * Compare one attempt's plan with its shards' results.
 * @param {{ plan: object | null, shards: Record<number, object | string | null>, runId?: number | string, attempt?: number, shardCount?: number,
 *   later?: { attempt: number, shards: Record<number, object | string | null> }[] }} input
 *   shards: shard number -> parsed Vitest JSON (or its text), null when that shard's artifact is missing; later: the results of the later attempts of the
 *   same run, ascending (a rerun of failed jobs holds only some shards): any one that readably passed a missed file makes it flaky
 * @returns {{ verdict: 'complete' | 'inconclusive' | 'not-applicable', kind: 'affected-candidate' | 'full-fallback' | null, reason: string,
 *   plannerVersion: string | null, mode: string | null, selected: number | null, total: number | null, misses: string[], collectionFailures: string[],
 *   collectionOutsidePlan: string[], redWithoutFailedFile: string[], failedOutsidePlan: string[] }}
 */
export function comparePair({ plan, shards, runId, attempt, later = [], shardCount = SHARDS }) {
  const base = { plannerVersion: plan?.plannerVersion ?? null, mode: plan?.mode ?? null, selected: null, total: null, misses: [], flaky: [], collectionFailures: [], collectionOutsidePlan: [], redWithoutFailedFile: [], failedOutsidePlan: [] }
  const out = (verdict, reason, kind = null, extra = {}) => ({ verdict, kind, reason, ...base, ...extra })
  const present = Object.values(shards).filter((s) => s !== null && s !== undefined)
  if (!plan && present.length === 0) return out('not-applicable', 'no plan and no results (a docs-only PR, or a run before the shadow existed)')
  if (!plan) return out('inconclusive', 'the plan artifact is missing')
  if (typeof plan !== 'object' || (plan.mode !== 'affected' && plan.mode !== 'full') || !Array.isArray(plan.tests) || typeof plan.plannerVersion !== 'string') {
    return out('inconclusive', 'the plan is malformed')
  }
  const m = plan.meta ?? {}
  if (runId !== undefined && m.runId != null && String(m.runId) !== String(runId)) return out('inconclusive', `the plan belongs to run ${m.runId}, not ${runId}`)
  if (attempt !== undefined && m.runAttempt != null && Number(m.runAttempt) !== Number(attempt)) return out('inconclusive', `the plan belongs to attempt ${m.runAttempt}, not ${attempt}`)

  const files = []
  const red = []
  const relative = () => {
    const root = repoRoot(files.map((f) => f.name), plan)
    return (n) => (root && posix(n).startsWith(`${root}/`) ? posix(n).slice(root.length + 1) : posix(n))
  }
  // an inconclusive pair cannot prove "no miss", but a test file that FAILED outside an affected plan in a shard that did parse is still a miss
  // candidate (a short result set cannot un-fail it): carried for triage, never shrunk to a count. Collection failures have their own list.
  const failedOutside = () => {
    if (plan.mode !== 'affected') return []
    const rel = relative()
    return [...new Set(files.filter((f) => f.failed && !f.collectionFailure).map((f) => rel(f.name)))].filter((t) => !plan.tests.includes(t)).sort()
  }
  const inconclusive = (reason, extra = {}) => out('inconclusive', reason, null, { failedOutsidePlan: failedOutside(), ...extra })
  // every available shard is read before an inconclusive verdict is returned (the FIRST reason is kept), so a failed unplanned file in a later shard is not lost
  let firstReason = null
  for (let s = 1; s <= shardCount; s++) {
    if (shards[s] === null || shards[s] === undefined) {
      firstReason ??= `the results of shard ${s}/${shardCount} are missing (cancelled, timed out or not uploaded)`
      continue
    }
    const parsed = parseVitestJson(shards[s])
    if (typeof parsed === 'string') {
      firstReason ??= `shard ${s}/${shardCount}: ${parsed}`
      continue
    }
    files.push(...parsed.files)
    if (parsed.ciOutcome !== 'success' && parsed.ciOutcome !== 'failure') {
      firstReason ??= `shard ${s}/${shardCount}: the step outcome was not recorded in its results`
      continue
    }
    if (parsed.ciOutcome === 'failure' && !parsed.files.some((f) => f.failed)) red.push(`shard ${s}/${shardCount}`)
  }
  const rel = relative()
  const collection = files.filter((f) => f.collectionFailure).map((f) => rel(f.name)).sort()
  const outside = plan.mode === 'affected' ? collection.filter((t) => !plan.tests.includes(t)) : []
  // a missing or unusable shard keeps its reason, but the readable shards' collection failures and red shards are miss candidates too: carried, not dropped
  if (firstReason) return inconclusive(firstReason, { collectionFailures: collection, collectionOutsidePlan: outside, redWithoutFailedFile: red })
  const total = new Set(files.map((f) => rel(f.name))).size
  if (collection.length) return inconclusive(`${collection.length} test file(s) failed to collect`, { collectionFailures: collection, collectionOutsidePlan: outside, redWithoutFailedFile: red, total })
  if (red.length) return inconclusive(`${red.join(' and ')} failed with no failed test file (an unhandled error or a crashed worker)`, { redWithoutFailedFile: red, total })
  // the two reports must hold the plan's whole test universe: a worker or setup failure can leave the JSON short, even empty
  if (plan.mode === 'full') {
    if (total === 0) return inconclusive('the results hold no test file', { total })
  } else {
    const universe = plan.counts?.universe
    if (!Number.isInteger(universe)) return inconclusive('the plan does not record its test universe', { total })
    if (total !== universe) return inconclusive(`the results cover ${total} test files, the plan's universe has ${universe}`, { total })
    const seen = new Set(files.map((f) => rel(f.name)))
    const absent = plan.tests.filter((t) => !seen.has(t))
    if (absent.length) return inconclusive(`${absent.length} planned test file(s) have no result`, { total })
  }

  if (plan.mode === 'full') return out('complete', 'the plan fell back to the full suite', 'full-fallback', { selected: total, total })
  const planned = new Set(plan.tests)
  const failedUnplanned = [...new Set(files.filter((f) => f.failed).map((f) => rel(f.name)))].filter((t) => !planned.has(t)).sort()
  // Any later attempt that READABLY and genuinely passed a file makes its failure a flake (order-independent: a later failure does not undo it, so the
  // same artifacts give the same verdict read in one night or across two, and mergePairs can stay one-way). A pass needs a shard whose own step outcome
  // is recorded and consistent (a red shard with no failed row proves nothing), and a row that is 'passed' with at least one passed assertion and none failed.
  // A file is flaky only if EVERY test that failed in the original run passed on the rerun: a rerun that skipped or dropped the failed test and passed a
  // sibling proves nothing about it, so the file stays a miss. (A failed file with no failed test row, e.g. an afterAll error, falls back to the file-level pass.)
  // Test ids are not unique (an it.each without a placeholder repeats a title), so ids are COUNTED: an id counts as cleared only if every rerun assertion with
  // that id passed and the rerun passed as many as the original run had in total (passed + unpassed: failed, skipped, todo): a duplicate omitted from the rerun keeps the miss.
  const countIds = (ids, into = new Map()) => {
    for (const x of ids) into.set(x, (into.get(x) ?? 0) + 1)
    return into
  }
  const failedIdsOf = new Map()
  for (const f of files) {
    if (!f.failed) continue
    const failedN = countIds(f.failedIds)
    const totals = failedIdsOf.get(rel(f.name)) ?? new Map()
    for (const id of failedN.keys()) totals.set(id, (totals.get(id) ?? 0) + f.passedIds.filter((x) => x === id).length + f.unpassedIds.filter((x) => x === id).length)
    failedIdsOf.set(rel(f.name), totals)
  }
  const laterPassed = new Set()
  for (const l of later) {
    for (let s = 1; s <= shardCount; s++) {
      if (l.shards?.[s] === null || l.shards?.[s] === undefined) continue
      const parsed = parseVitestJson(l.shards[s])
      if (typeof parsed === 'string') continue
      if (parsed.ciOutcome !== 'success' && !(parsed.ciOutcome === 'failure' && parsed.files.some((f) => f.failed))) continue
      for (const f of parsed.files) {
        if (!f.executedPass) continue
        const passedN = countIds(f.passedIds)
        const unpassedN = countIds(f.unpassedIds)
        if ([...(failedIdsOf.get(rel(f.name)) ?? [])].every(([id, n]) => (passedN.get(id) ?? 0) >= n && !unpassedN.has(id))) laterPassed.add(rel(f.name))
      }
    }
  }
  const flaky = failedUnplanned.filter((t) => laterPassed.has(t))
  const misses = failedUnplanned.filter((t) => !laterPassed.has(t))
  const reason = misses.length ? `${misses.length} failed test file(s) were not in the plan` : flaky.length ? `${flaky.length} failed test file(s) outside the plan passed on a rerun of the same run (flaky)` : 'every failed test file was in the plan'
  return out('complete', reason, 'affected-candidate', { selected: plan.tests.length, total, misses, flaky })
}

/**
 * Pairs keyed by `runId:attempt`; a pair already settled is kept, a new one or one flagged `retry` (artifacts listed but unreadable: a transient
 * download failure) is replaced by the fresh, and so is one whose misses a rerun has since turned into flakes. An inconclusive pair WITHOUT `retry` (an artifact absent on a finished attempt) never changes.
 * A fresh pair flagged `artifactsExpired` (every listed artifact of the run expired: it holds no evidence) never replaces a previous pair: the old record
 * (its failedOutsidePlan, collection failures, red shards) is kept and its `retry` flag cleared and its "(retried tomorrow)" reason reworded to say it is not retried, as are the `retry` flags of the run's other previous pairs
 * (a rerun's fresh pair has another key), so the run stops being refetched. With no previous pair at its key it is recorded as any other.
 */
export function mergePairs(previous, fresh) {
  const byKey = new Map()
  for (const p of previous ?? []) byKey.set(p.key, p)
  for (const p of fresh ?? []) {
    const old = byKey.get(p.key)
    if (p.artifactsExpired === true) {
      for (const [k, o] of byKey) if (o.runId === p.runId && o.retry === true) byKey.set(k, { ...o, retry: false, reason: String(o.reason ?? '').replace(/\(retried tomorrow\)$/, '(its artifacts have expired; not retried)') })
      if (old) continue
    }
    // a settled pair holding a miss is replaced by a fresh one that reclassified part of it as flaky (a rerun passed the file)
    const reclassified = (old?.misses?.length ?? 0) > 0 && (p.flaky?.length ?? 0) > 0 && p.misses.length < old.misses.length
    if (!old || old.retry === true || reclassified) byKey.set(p.key, p)
  }
  return [...byKey.values()].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.key.localeCompare(b.key))
}

const median = (xs) => {
  if (xs.length === 0) return null
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}
const round = (n) => (n === null ? null : Math.round(n * 1000) / 1000)

/**
 * The numbers of the shadow phase, per plannerVersion.
 * @param {object[]} pairs pair records: { key, runId, attempt, url, createdAt, verdict, kind, reason, plannerVersion, selected, total, misses, collectionFailures,
 *   collectionOutsidePlan, redWithoutFailedFile, failedOutsidePlan, retry }
 */
export function buildReport(pairs, { generatedAt = new Date().toISOString(), windowDays = null } = {}) {
  const versions = new Map()
  for (const p of pairs) {
    const v = p.plannerVersion ?? 'none'
    if (!versions.has(v)) versions.set(v, [])
    versions.get(v).push(p)
  }
  /** @type {Record<string, any>} */
  const byPlannerVersion = {}
  for (const [version, list] of versions) {
    const affected = list.filter((p) => p.verdict === 'complete' && p.kind === 'affected-candidate')
    const full = list.filter((p) => p.verdict === 'complete' && p.kind === 'full-fallback')
    const fractions = affected.filter((p) => p.total > 0).map((p) => p.selected / p.total)
    const misses = affected.filter((p) => p.misses.length > 0)
    byPlannerVersion[version] = {
      affectedCandidatePairs: affected.length,
      fullFallbackPairs: full.length,
      inconclusivePairs: list.filter((p) => p.verdict === 'inconclusive').length,
      notApplicable: list.filter((p) => p.verdict === 'not-applicable').length,
      fallbackRate: affected.length + full.length ? round(full.length / (affected.length + full.length)) : null,
      selectedFractionMean: fractions.length ? round(fractions.reduce((a, b) => a + b, 0) / fractions.length) : null,
      selectedFractionMedian: round(median(fractions)),
      missPairs: misses.length,
      misses: misses.map((p) => ({ runId: p.runId, attempt: p.attempt, url: p.url, tests: p.misses })),
      flakyPairs: affected.filter((p) => p.flaky?.length > 0).length,
      flaky: affected.filter((p) => p.flaky?.length > 0).map((p) => ({ runId: p.runId, attempt: p.attempt, url: p.url, tests: p.flaky })),
      collectionOutsidePlan: list.filter((p) => p.collectionOutsidePlan?.length).map((p) => ({ runId: p.runId, attempt: p.attempt, url: p.url, tests: p.collectionOutsidePlan })),
      redWithoutFailedFile: list.filter((p) => p.redWithoutFailedFile?.length).map((p) => ({ runId: p.runId, attempt: p.attempt, url: p.url, tests: p.redWithoutFailedFile })),
      failedOutsidePlan: list.filter((p) => p.failedOutsidePlan?.length).map((p) => ({ runId: p.runId, attempt: p.attempt, url: p.url, tests: p.failedOutsidePlan })),
      inconclusiveReasons: countBy(list.filter((p) => p.verdict === 'inconclusive').map((p) => p.reason.replace(/\d+/g, 'N'))),
      toBar: Math.max(0, TARGET_PAIRS - affected.length),
      meetsBar: affected.length >= TARGET_PAIRS && misses.length === 0,
    }
  }
  const latest = [...pairs].filter((p) => p.plannerVersion).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0]
  return {
    generatedAt,
    windowDays,
    target: { completeAffectedCandidatePairs: TARGET_PAIRS, misses: 0 },
    currentPlannerVersion: latest?.plannerVersion ?? null,
    pairs: pairs.length,
    byPlannerVersion,
  }
}

function countBy(xs) {
  const o = {}
  for (const x of xs) o[x] = (o[x] ?? 0) + 1
  return o
}

const pct = (x) => (x === null ? 'n/a' : `${(x * 100).toFixed(1)}%`)

/** The job-summary Markdown of a report. */
export function reportMarkdown(report) {
  const lines = [
    '## Affected-unit shadow: plans vs the full runs',
    '',
    `Bar for activation: at least ${report.target.completeAffectedCandidatePairs} complete affected-candidate pairs with ${report.target.misses} misses on the FINAL planner version (a planner change restarts the count). Pairs counted: ${report.pairs}.`,
    '',
    '| planner | affected-candidate | full-fallback | inconclusive | fallback rate | selected (mean / median) | miss pairs | to the bar |',
    '|---|---|---|---|---|---|---|---|',
  ]
  const current = report.currentPlannerVersion
  for (const [v, s] of Object.entries(report.byPlannerVersion)) {
    lines.push(
      `| ${v}${v === current ? ' (current)' : ''} | ${s.affectedCandidatePairs} | ${s.fullFallbackPairs} | ${s.inconclusivePairs} | ${pct(s.fallbackRate)} | ${pct(s.selectedFractionMean)} / ${pct(s.selectedFractionMedian)} | ${s.missPairs} | ${s.meetsBar ? 'MET' : `${s.toBar} more`} |`,
    )
  }
  for (const [v, s] of Object.entries(report.byPlannerVersion)) {
    if (s.misses.length) {
      lines.push('', `### Misses, planner ${v}`, '(a failed test file the plan did not select; triage each: a test that also fails on main is not a planner miss)')
      for (const m of s.misses) lines.push(`- ${m.url ?? `run ${m.runId}`} (attempt ${m.attempt}): ${m.tests.join(', ')}`)
    }
    if (s.flaky?.length) {
      lines.push('', `### Flaky, planner ${v} (${s.flakyPairs} pair(s))`, '(a failed test file outside the plan that PASSED on a later attempt of the same run: not a miss, not a pass; the pair still counts toward the bar)')
      for (const m of s.flaky) lines.push(`- ${m.url ?? `run ${m.runId}`} (attempt ${m.attempt}): ${m.tests.join(', ')}`)
    }
    if (s.collectionOutsidePlan.length) {
      lines.push('', `### Collection failures outside the plan, planner ${v}`, '(a test file the plan did not select failed to load: a miss candidate, e.g. an import or a read of a file the PR changed; triage each)')
      for (const m of s.collectionOutsidePlan) lines.push(`- ${m.url ?? `run ${m.runId}`} (attempt ${m.attempt}): ${m.tests.join(', ')}`)
    }
    if (s.redWithoutFailedFile.length) {
      lines.push('', `### Red shards with no failed test file, planner ${v}`, '(the full run failed but no test file did: an unhandled error or a crashed worker; the plan could have missed it; triage each)')
      for (const m of s.redWithoutFailedFile) lines.push(`- ${m.url ?? `run ${m.runId}`} (attempt ${m.attempt}): ${m.tests.join(', ')}`)
    }
    if (s.failedOutsidePlan.length) {
      lines.push('', `### Failed test files outside the plan in an inconclusive pair, planner ${v}`, '(the pair is incomplete, but these files failed and the plan did not select them: a miss candidate; triage each)')
      for (const m of s.failedOutsidePlan) lines.push(`- ${m.url ?? `run ${m.runId}`} (attempt ${m.attempt}): ${m.tests.join(', ')}`)
    }
    const why = Object.entries(s.inconclusiveReasons)
    if (why.length) lines.push('', `Inconclusive, planner ${v}: ${why.map(([r, n]) => `${n} x ${r}`).join('; ')}`)
  }
  return `${lines.join('\n')}\n`
}
