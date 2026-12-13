// Split `verify-sql-arms.mjs --all` into balanced shards, so CI can run them as parallel jobs
// (migration-replay.yml job `sql-arms-shard`). Pure: no fs, no process, no clock.
//
// WHY. The specs run strictly one after another, each in its own postgres container: 173 specs
// were ~104 min serial on 2026-12-04, and three shards reached 27-44 min (one was cancelled at the
// 45-min job limit, #3009). Six shards of ~17.5 min each from 2026-12-04; eight since 2026-12-12 (the
// slowest of six was 21 min against a ~12 min floor: rls-b2-differential alone is ~11.7 min).
//
// BALANCE. Greedy LPT (longest processing time first): specs sorted by weight descending, each
// handed to the currently lightest shard. Deterministic — same names in any order give the same
// split — so a re-run of a red shard re-runs the same specs.
//
// WEIGHTS. Seconds, from the six `replay / SQL arms (shard i/6)` jobs of merge-queue run 48977924587 on
// 2026-12-12 (GitHub-hosted runners, one sample per spec), only for specs of 12 s or more. To refresh, re-measure from the `PASS  Ns  name.mjs`
// lines of the shard job logs. Everything else gets DEFAULT_WEIGHT_S. STALE WEIGHTS ONLY
// UNBALANCE THE SHARDS, NEVER DROP A SPEC: every name lands in exactly one shard whatever the
// map says, so a renamed or new spec needs no edit here to be run.

export const DEFAULT_WEIGHT_S = 10

/** @type {Record<string, number>} spec file name (without `.mjs`) -> measured seconds */
export const SPEC_WEIGHTS_S = {
  '000-rls-differential-selftest': 101,
  '000-runner-sentinel-selftest': 12,
  '20260908040000-acl-drift': 16,
  '20260910100000-anon-revoke-sweep': 32,
  '20260916-ci-supervisor-scope': 12,
  '20260924120000-augmentation-security': 14,
  '20261002090000-sa-payroll-own-or-admin-rls': 15,
  '20261003100000-sa-payroll-submit-fingerprint': 18,
  '20261005120000-store-group-names': 52,
  '20261005150000-sa-payroll-dmc-window-unique': 49,
  '20261006090000-planet-sports-inspection-active-user': 13,
  '20261006160000-option-lists': 38,
  '20261006200000-render-followups-additive': 22,
  '20261007140000-detachment-termination-guard': 15,
  '20261008130000-dmc-added-guards-admin-tier': 13,
  '20261008150000-sa-client-heads': 18,
  '20261008150200-guard-uirs-client-id-resync': 22,
  '20261008190000-dar-source-of-truth': 50,
  '20261009085900-apply-unit-semantics': 18,
  '20261009140000-placeholder-keys': 91,
  '20261010090100-dq-notify-claims': 17,
  '20261010100000-sa-soundoff-corrections-schema': 24,
  '20261010100100-sa-soundoff-corrections-rpcs': 232,
  '20261010100200-sa-soundoff-guarded-trash': 87,
  '20261013090600-rls-b1-differential': 133,
  '20261014140000-sa-soundoff-correction-requests': 52,
  '20261014140200-sa-soundoff-insert-lock': 53,
  '20261019120000-sa-sibling-tables-own-sa': 27,
  '20261019121500-photo-paths-decode': 33,
  '20261019121900-storage-retirements': 85,
  '20261019122000-photo-thumbnails': 24,
  '20261019122100-movement-documents': 44,
  '20261019122200-selfie-retention': 60,
  '20261020100001-sa-soundoff-guards': 50,
  '20261020100001-sa-soundoff-guards-writes': 206,
  '20261029100000-sa-correction-reviewer-time': 58,
  '20261030090700-rls-b2-differential': 701,
  '20261031090000-doc201-apply-import-writes': 58,
  '20261031120200-stats-import-days-rollback': 92,
  '20261104120000-sp-inspection-visit-dates-lock': 40,
  '20261105120200-stats-import-returns-rollback': 259,
  '20261108120000-gm-file-movement-race': 39,
  '20261110140000-detachment-auto-close': 16,
  '20261111100100-stats-import-windows': 32,
  '20261111100101-stats-import-windows-rollback': 146,
  '20261111210000-closed-store-race': 35,
  '20261111210000-closed-store-rollback': 13,
  '20261111230000-detachment-auto-close-staffing-recheck': 42,
  '20261118120300-return-now-filed-rollback': 58,
  '20261121110000-sa-territory-apply-races': 38,
  '20261122100000-idof-auto-close-choice': 25,
  '20261125100000-mcdo-link-race': 14,
  '20261125120100-loan-followups-rollback': 26,
  '20261127100000-mcdo-store-code-sync-race': 22,
  '20261128100000-closed-store-batch-race': 24,
  '20261128100000-closed-store-batch-rollback': 16,
  '20261128100100-materialize-store-closed-race': 17,
  '20261203100000-doc201-licence-notice-races': 22,
  '20261205100100-beyond12-concurrency': 24,
  '20261206100000-materialize-request-recheck-race': 95,
  '20261215100000-storage-claim-hardening': 76,
  '20261216090800-rls-b3a-differential': 509,
  '20261216090801-rls-b3a-lock-probes': 16,
  '20261216090802-rls-b3a-coverage-differential': 96,
  '20261217110000-soundoff-dup-check-fast': 12,
  '20261218100000-det-inspection-visit-dates-lock': 70,
  '20261219100100-mcdo-guiguinto-retag-states': 17,
  '20261220100000-doc201-month-end-list': 24,
  '20261220120000-training-recert-kpis': 12,
  '20261227100100-licence-posting-race': 21,
  '20261229100101-master-sheet-import-race': 24,
  '20261231100200-sa-store-links-camarin-dedupe-states': 12,
  '20261231300000-reseed-placeholder-race': 13,
  '20270104100000-master-sheet-check-claim-publish-race': 24,
  '20270105100000-doc201-import-confirm-lock-order': 16,
  '20270106110000-dayoff-return-locked-recheck': 19,
  '20270107100000-doc201-marker-protocol': 34,
  '20270111100300-dayoff-return-bounded-locks': 124,
  '20270112100300-resignation-notice-site-race': 29,
  '20270113100200-dayoff-return-mixed-chain': 21,
  '20270114100300-resignation-overdue-movement-race': 31,
  '20270116100400-master-sheet-import-lock-order': 18,
  '20270116100700-website-leads-scaffold-client-races': 16,
  '20270116210000-dar-payroll-claims': 111,
  '20270117100500-dayoff-return-status-change': 35,
  '20270117100900-materialize-inherited-login-no-role': 17,
  '20270118120000-master-sheet-auto-pair-yields': 48,
  '20270119100200-merge-detachment-locks': 171,
  '20270120120200-accessibility-address-check-concurrency': 27,
  '20270120130050-dmc-issue-sign-token-race': 41,
  '20270121090000-dtr-flags-recompute-old-site': 12,
  '20270123090000-dtr-flags-wait-then-queue': 53,
  '20270124120100-dayoff-release-evidence': 31,
  '20270126100000-undo-keeps-newer-ledger': 17,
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
