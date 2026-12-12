// Split `verify-sql-arms.mjs --all` into balanced shards, so CI can run them as parallel jobs
// (migration-replay.yml job `sql-arms-shard`). Pure: no fs, no process, no clock.
//
// WHY. The specs run strictly one after another, each in its own postgres container: 173 specs
// were ~104 min serial on 2026-12-04, and three shards reached 27-44 min (one was cancelled at the
// 45-min job limit, #3009). Now six shards of ~17.5 min each.
//
// BALANCE. Greedy LPT (longest processing time first): specs sorted by weight descending, each
// handed to the currently lightest shard. Deterministic — same names in any order give the same
// split — so a re-run of a red shard re-runs the same specs.
//
// WEIGHTS. Seconds, the median of 21 green merge_group shard jobs on 2026-12-03/04 (GitHub-hosted
// runners), only for specs of 12 s or more. To refresh, re-measure from the `PASS  Ns  name.mjs`
// lines of the shard job logs. Everything else gets DEFAULT_WEIGHT_S. STALE WEIGHTS ONLY
// UNBALANCE THE SHARDS, NEVER DROP A SPEC: every name lands in exactly one shard whatever the
// map says, so a renamed or new spec needs no edit here to be run.

export const DEFAULT_WEIGHT_S = 10

/** @type {Record<string, number>} spec file name (without `.mjs`) -> measured seconds */
export const SPEC_WEIGHTS_S = {
  '000-rls-differential-selftest': 106,
  '20260908010000-revoke-anon': 18,
  '20260908040000-acl-drift': 16,
  '20260910100000-anon-revoke-sweep': 16,
  '20260924120000-augmentation-security': 13,
  '20260925100000-augmentation-tenant-jrf': 12,
  '20261002090000-sa-payroll-own-or-admin-rls': 14,
  '20261003100000-sa-payroll-submit-fingerprint': 19,
  '20261005120000-store-group-names': 55,
  '20261005150000-sa-payroll-dmc-window-unique': 52,
  '20261006090000-planet-sports-inspection-active-user': 14,
  '20261006160000-option-lists': 47,
  '20261006200000-render-followups-additive': 24,
  '20261007140000-detachment-termination-guard': 20,
  '20261007150000-sa-other-activities-write-rls': 12,
  '20261008130000-dmc-added-guards-admin-tier': 13,
  '20261008150000-sa-client-heads': 19,
  '20261008150100-sa-uir-alias-repair': 12,
  '20261008150200-guard-uirs-client-id-resync': 26,
  '20261008190000-dar-source-of-truth': 50,
  '20261009085900-apply-unit-semantics': 20,
  '20261009140000-placeholder-keys': 89,
  '20261010090100-dq-notify-claims': 19,
  '20261010100000-sa-soundoff-corrections-schema': 30,
  '20261010100100-sa-soundoff-corrections-rpcs': 237,
  '20261010100200-sa-soundoff-guarded-trash': 95,
  '20261012100200-dq-confirm-post-digest': 12,
  '20261013090600-rls-b1-differential': 211,
  '20261014140000-sa-soundoff-correction-requests': 59,
  '20261014140200-sa-soundoff-insert-lock': 57,
  '20261019120000-sa-sibling-tables-own-sa': 33,
  '20261019121500-photo-paths-decode': 35,
  '20261019121900-storage-retirements': 80,
  '20261019122000-photo-thumbnails': 31,
  '20261019122100-movement-documents': 68,
  '20261019122200-selfie-retention': 63,
  '20261020100001-sa-soundoff-guards': 57,
  '20261020100001-sa-soundoff-guards-writes': 231,
  '20261020100101-sa-soundoffs-revoke-session-writes': 15,
  '20261029100000-sa-correction-reviewer-time': 64,
  '20261030090700-rls-b2-differential': 924,
  '20261031090000-doc201-apply-import-writes': 59,
  '20261031120200-stats-import-days-rollback': 83,
  '20261104120000-sp-inspection-visit-dates-lock': 42,
  '20261104150100-sa-payroll-day-flags': 13,
  '20261105120200-stats-import-returns-rollback': 227,
  '20261107140000-license-followups-race': 12,
  '20261108120000-gm-file-movement-race': 40,
  '20261110140000-detachment-auto-close': 18,
  '20261111100100-stats-import-windows': 36,
  '20261111100101-stats-import-windows-rollback': 127,
  '20261111210000-closed-store-race': 34,
  '20261111210000-closed-store-rollback': 19,
  '20261111230000-detachment-auto-close-staffing-recheck': 45,
  '20261118120300-return-now-filed-rollback': 76,
  '20261121110000-sa-territory-apply-races': 41,
  '20261122100000-idof-auto-close-choice': 28,
  '20261125100000-mcdo-link-race': 12,
  '20261125120100-loan-followups-rollback': 35,
  '20261127100000-mcdo-store-code-sync-race': 26,
  '20261128100000-closed-store-batch-race': 29,
  '20261128100000-closed-store-batch-rollback': 17,
  '20261128100100-materialize-store-closed-race': 17,
  '20261203100000-doc201-licence-notice-races': 22,
  '20261205100100-beyond12-concurrency': 24,
  '20261206100000-materialize-request-recheck-race': 104,
  '20261211100000-storage-refs-thumb-protection': 14,
  '20261215100000-storage-claim-hardening': 116,
  '20261216090800-rls-b3a-differential': 509,
  '20261216090801-rls-b3a-lock-probes': 18,
  '20261216090802-rls-b3a-coverage-differential': 92,
  '20261217100000-beyond12-reminder-claim': 12,
  '20261217110000-soundoff-dup-check-fast': 15,
  '20261218100000-det-inspection-visit-dates-lock': 69,
  '20261219100100-mcdo-guiguinto-retag-states': 18,
  '20261220100000-doc201-month-end-list': 24,
  '20261220120000-training-recert-kpis': 14,
  '20261227100100-licence-posting-race': 20,
  '20261229100101-master-sheet-import-race': 25,
  '20261231100200-sa-store-links-camarin-dedupe-states': 15,
  '20261231100300-licence-onduty-notice-hold-race': 12,
  '20261231300000-reseed-placeholder-race': 17,
  '20270104100000-master-sheet-check-claim-publish-race': 25,
  '20270105100000-doc201-import-confirm-lock-order': 18,
  '20270106110000-dayoff-return-locked-recheck': 19,
  '20270107100000-doc201-marker-protocol': 30,
  '20270111100300-dayoff-return-bounded-locks': 137,
  '20270112100300-resignation-notice-site-race': 30,
  '20270113100200-dayoff-return-mixed-chain': 23,
  '20270114100300-resignation-overdue-movement-race': 34,
  '20270116100400-master-sheet-import-lock-order': 19,
  '20270116100700-website-leads-scaffold-client-races': 16,
  '20270116210000-dar-payroll-claims': 108,
  '20270117100500-dayoff-return-status-change': 35,
  '20270118120000-master-sheet-auto-pair-yields': 45,
}

export const MAX_SHARDS = 8

/**
 * Parse `i/n` (1 <= i <= n <= 8, plain decimal integers). Anything else throws RangeError:
 * a typo must never silently mean "all specs" (or "no specs").
 * @param {unknown} str
 * @returns {{ index: number, total: number }}
 */
export function parseShard(str) {
  const m = typeof str === 'string' ? /^([1-9]\d*)\/([1-9]\d*)$/.exec(str) : null
  if (!m) throw new RangeError(`--shard must look like i/n (e.g. 2/3), got ${JSON.stringify(str)}`)
  const index = Number(m[1])
  const total = Number(m[2])
  if (total > MAX_SHARDS) throw new RangeError(`--shard ${str}: n must be at most ${MAX_SHARDS}`)
  if (index > total) throw new RangeError(`--shard ${str}: i must be between 1 and n`)
  return { index, total }
}

const baseName = (name) => name.replace(/\.mjs$/, '')

/**
 * The spec names that belong to shard `index` of `total` (1-based), in sorted order.
 * @param {string[]} names  spec file names, e.g. `20261013090600-rls-b1-differential.mjs`
 * @param {{ index: number, total: number, weights?: Record<string, number> }} opts
 * @returns {string[]}
 */
export function pickShard(names, { index, total, weights = SPEC_WEIGHTS_S }) {
  if (!Number.isInteger(total) || total < 1 || !Number.isInteger(index) || index < 1 || index > total) {
    throw new RangeError(`bad shard ${index}/${total}`)
  }
  const weightOf = (n) => weights[baseName(n)] ?? DEFAULT_WEIGHT_S
  const order = [...new Set(names)].sort((a, b) => weightOf(b) - weightOf(a) || (a < b ? -1 : a > b ? 1 : 0))
  const load = new Array(total).fill(0)
  const buckets = Array.from({ length: total }, () => /** @type {string[]} */ ([]))
  for (const n of order) {
    let k = 0 // lowest load wins; the lowest index breaks a tie
    for (let s = 1; s < total; s++) if (load[s] < load[k]) k = s
    buckets[k].push(n)
    load[k] += weightOf(n)
  }
  return buckets[index - 1].sort()
}

/**
 * What one `--all` run executes once the frozen-proof skip (scripts/lib/sql-arms-frozen.mjs) and an optional shard are
 * both in play. The split is over the FULL listing, never over the post-skip list: every shard then agrees on it even
 * when one shard's skip decision failed closed (skipped nothing) and another's did not, so a spec can never fall
 * between shards — a skipped proof only shortens its own shard.
 * @param {{ names: string[], skip: ReadonlySet<string>, shard: { index: number, total: number } | null, weights?: Record<string, number> }} input
 * @returns {{ mine: string[], toRun: string[], skipped: string[] }} this run's share of the listing, what it executes,
 *   and what it skips (both in listing order)
 */
export function planRun({ names, skip, shard, weights = SPEC_WEIGHTS_S }) {
  const mine = shard ? pickShard(names, { ...shard, weights }) : [...names]
  return { mine, toRun: mine.filter((n) => !skip.has(n)), skipped: mine.filter((n) => skip.has(n)) }
}
