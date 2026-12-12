// lib/store-shifts/ask-sa-eligibility.ts
//
// Pure helpers for the bulk "Ask SAs" action (notifySaAboutDqBulk in
// app/dashboard/admin/master-lists/stores/dq-fix-actions.ts, spec §6).
//
// Lives outside the 'use server' file because such a file may export only async functions.
// Everything here is derived from server-loaded data: the client only ever names WHICH
// (store, shift) pairs it wants, and the server decides which of them may be messaged.

import type { DqItem } from './manpower-rollup'
import type { BackfillSuggestion } from './load-dq-fix-context'

/** One call may ask at most this many (store, shift) targets. */
export const ASK_SA_CAP = 100

export type AskSaShift = 'day' | 'night'
/** At most this many targets are sent at once. Claims are per (store, shift) and the RPC is atomic,
 *  so parallel targets cannot double-send; the bound keeps the DB / email provider calm. */
export const ASK_SA_CONCURRENCY = 4
/** Wall-clock budget for one bulk call, measured from the start of the action. A server action runs
 *  under its invoking page's segment config (app/dashboard/layout.tsx: maxDuration = 60), and a call
 *  killed mid-loop returns no summary yet burns one of the 5 hourly bulk calls. Past this budget no NEW
 *  target is started; the rest are reported as `not_started` (press again — the claim makes a re-run
 *  idempotent). */
export const ASK_SA_TIME_BUDGET_MS = 45_000
/** The tail of the budget kept for the work AFTER the SA lookups: the digest RPC, the digest emails and building the
 *  summary. SA lookups (store + SA logins, one per distinct store) stop at ASK_SA_TIME_BUDGET_MS - ASK_SA_RESERVE_MS;
 *  a pair whose lookup did not finish by then is `not_started` and is never claimed. */
export const ASK_SA_RESERVE_MS = 10_000

export type AskSaTarget = { detId: string; shift: AskSaShift }
export type AskSaSkipReason =
  | 'already_sent' | 'no_sa' | 'no_login' | 'opted_out' | 'disabled' | 'not_eligible' | 'error'
  /** Never attempted: the time budget ran out first. Safe to press again. */
  | 'not_started'
/** The groups the result summary shows. `other` keeps not_eligible / opted_out / disabled / error rows
 *  from being silently dropped. `not_started` is its own group because its remedy differs (press
 *  again) and lumping it into `other` would make "other: 40 stores" look like 40 problems. */
export type AskSaBucket = 'already_sent' | 'no_login' | 'other' | 'not_started'

const keyOf = (t: AskSaTarget) => `${t.detId}:${t.shift}`

/** Pure: drop repeats of the same store + shift, keeping first-seen order. */
export function dedupeAskSaTargets(targets: AskSaTarget[]): AskSaTarget[] {
  const seen = new Set<string>()
  const out: AskSaTarget[] = []
  for (const t of targets) {
    const k = keyOf(t)
    if (seen.has(k)) continue
    seen.add(k)
    out.push({ detId: t.detId, shift: t.shift })
  }
  return out
}

/**
 * Pure: split the requested targets into those the server may message and those it may not.
 * Eligible = the store+shift has an `idof_no_window` data-quality item, its window is STILL
 * blank (`missing[shift]`) and the evidence window holds exactly zero sound-off starts. A
 * store with sound-off evidence has a guard on post, so the office can usually fill the window
 * itself; a stale or tampered client must not be able to message SAs about it. Missing
 * evidence is never read as zero.
 */
export function eligibleAskSaTargets(
  targets: AskSaTarget[],
  dq: DqItem[],
  backfill: Record<string, BackfillSuggestion>,
): { eligible: AskSaTarget[]; notEligible: AskSaTarget[] } {
  const flagged = new Set(dq.filter((i) => i.kind === 'idof_no_window').map((i) => `${i.detId}:${i.shift}`))
  const eligible: AskSaTarget[] = []
  const notEligible: AskSaTarget[] = []
  for (const t of dedupeAskSaTargets(targets)) {
    const b = backfill[t.detId]
    const ok = flagged.has(keyOf(t)) && b?.missing[t.shift] === true && b.evidence[t.shift]?.starts === 0
    ;(ok ? eligible : notEligible).push(t)
  }
  return { eligible, notEligible }
}

/** Operator-facing text for a shift that was not sent. */
const REASON_LABEL: Record<AskSaSkipReason, string> = {
  already_sent: 'already asked', no_sa: 'no SA assigned', no_login: 'no SA login', opted_out: 'opted out',
  disabled: 'turned off', not_eligible: 'no longer eligible', error: 'failed', not_started: 'not started',
}

const bucketOf = (r: AskSaSkipReason): AskSaBucket =>
  r === 'not_started' ? 'not_started'
    : r === 'already_sent' ? 'already_sent' : r === 'no_sa' || r === 'no_login' ? 'no_login' : 'other'

/** Severity when one store's shifts were skipped for different reasons: a failure must
 *  never hide behind "already asked". Lower wins. */
const SEVERITY: Record<AskSaBucket, number> = { not_started: 0, other: 1, already_sent: 2, no_login: 3 }

export type AskSaStoreSent = {
  detId: string; store: string; shifts: AskSaShift[]
  /** The reason of each shift that was NOT sent (absent when every shift went out). The summary buckets fold a
   *  store to one worst reason for display; the client's retry decision needs each shift's OWN reason, or a
   *  store-level reason (e.g. not_eligible) would also finish a sibling shift that merely failed (error). */
  shiftReasons?: Partial<Record<AskSaShift, AskSaSkipReason>>
}
export type AskSaStoreSkipped = AskSaStoreSent & { reason: AskSaSkipReason; bucket: AskSaBucket }
export type AskSaSummary = {
  /** DISTINCT stores that had at least one shift sent. */
  sent: AskSaStoreSent[]
  /** DISTINCT stores with nothing sent, each in exactly one bucket. */
  skipped: AskSaStoreSkipped[]
  /** Store names per bucket (distinct stores, first-seen order) — what the summary line lists.
   *  `not_started` lists EVERY store with at least one never-attempted shift, even one that was
   *  also sent for its other shift (press again to finish it); such a store is in `sent` only,
   *  not in `skipped`. A partly-sent store whose other shift failed or has no SA login is likewise listed
   *  under `other` / `no_login` (not `already_sent`: the SAs were asked). */
  buckets: Record<AskSaBucket, string[]>
}

/**
 * Pure: fold per-(store, shift) outcomes (`reason: null` = sent) into DISTINCT-store counts.
 * A store with any shift sent counts once under `sent` and is not also listed as skipped
 * (the SAs were asked); otherwise it appears once under `skipped`, in the bucket of its
 * most severe reason.
 */
export function askSaBuckets(
  outcomes: { detId: string; store: string; shift: AskSaShift; reason: AskSaSkipReason | null }[],
): AskSaSummary {
  const byStore = new Map<string, { store: string; sentShifts: AskSaShift[]; skipped: { shift: AskSaShift; reason: AskSaSkipReason }[] }>()
  for (const o of outcomes) {
    const e = byStore.get(o.detId) ?? { store: o.store, sentShifts: [], skipped: [] }
    if (o.reason === null) e.sentShifts.push(o.shift)
    else e.skipped.push({ shift: o.shift, reason: o.reason })
    byStore.set(o.detId, e)
  }
  const sent: AskSaStoreSent[] = []
  const skipped: AskSaStoreSkipped[] = []
  const buckets: Record<AskSaBucket, string[]> = { already_sent: [], no_login: [], other: [], not_started: [] }
  for (const [detId, e] of byStore) {
    if (e.skipped.some((x) => x.reason === 'not_started')) buckets.not_started.push(e.store)
    const shiftReasons = Object.fromEntries(e.skipped.map((x) => [x.shift, x.reason])) as Partial<Record<AskSaShift, AskSaSkipReason>>
    if (e.sentShifts.length > 0) {
      // A shift of a partly-sent store that failed (or has no SA login) is named in its bucket too, once per store, so
      // the result is a warning and says so. "Already asked" is not a problem and not_started is listed above.
      // The entry names the shift and why ("Alpha (night: failed)"), formatted here while the detId's own reasons are at hand:
      // joining back by store name would mix up two stores that share a name.
      const unsent = e.skipped.filter((x) => x.reason !== 'already_sent' && x.reason !== 'not_started')
      const entry = unsent.length > 0 ? `${e.store} (${unsent.map((x) => `${x.shift}: ${REASON_LABEL[x.reason]}`).join(', ')})` : e.store
      for (const b of new Set(unsent.map((x) => bucketOf(x.reason)))) buckets[b].push(entry)
      sent.push({ detId, store: e.store, shifts: e.sentShifts, ...(e.skipped.length > 0 ? { shiftReasons } : {}) })
      continue
    }
    const worst = e.skipped.reduce((a, b) => (SEVERITY[bucketOf(b.reason)] < SEVERITY[bucketOf(a.reason)] ? b : a))
    const bucket = bucketOf(worst.reason)
    skipped.push({ detId, store: e.store, shifts: e.skipped.map((s) => s.shift), reason: worst.reason, bucket, shiftReasons })
    if (bucket !== 'not_started') buckets[bucket].push(e.store)
  }
  return { sent, skipped, buckets }
}

/**
 * Run `worker` over `items` with at most `concurrency` in flight, in deterministic slots: the
 * result at index i belongs to items[i]. Before STARTING each item the clock is read; once it reaches
 * `deadlineAt` no further item is started and every remaining one comes back `started: false`
 * (items already running are allowed to finish). Each item is started at most once. `now` is injected
 * so tests drive time by hand.
 *
 * A worker that THROWS rejects the whole run (Promise.all) and drops every other slot's result, so the caller
 * must catch per item and return a value instead — as notifySaAboutDqBulk does.
 */
export async function runBounded<T, R>(
  items: T[],
  worker: (item: T, index: number) => Promise<R>,
  opts: { concurrency: number; now: () => number; deadlineAt: number },
): Promise<({ started: true; value: R } | { started: false })[]> {
  const out: ({ started: true; value: R } | { started: false })[] = items.map(() => ({ started: false as const }))
  let next = 0
  const lane = async () => {
    while (next < items.length) {
      if (opts.now() >= opts.deadlineAt) return
      const i = next++
      out[i] = { started: true, value: await worker(items[i], i) }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency, items.length)) }, lane))
  return out
}

/**
 * runBounded plus a PER-ITEM deadline. runBounded only stops STARTING work: an item already running when the deadline
 * passes would still be awaited, and one stuck lookup could push the whole action past the page's 60 s limit. Here every
 * item also races the time left to `deadlineAt`: an item still running at the deadline is ABANDONED — its slot comes
 * back `started: false` (exactly like an item never started) and its late result is ignored, so the caller can treat
 * "not finished in time" as "not attempted" and never act on a result that arrives after the cut-off.
 *
 * The worker must be safe to abandon (a read, no side effect the caller depends on). A worker that THROWS before the
 * deadline rejects the run, as in runBounded: the caller catches per item. One that rejects after being abandoned is
 * swallowed (no unhandled rejection). `now` is injected; the race itself uses a real timer for the remaining time.
 */
export async function runBoundedWithDeadline<T, R>(
  items: T[],
  worker: (item: T, index: number) => Promise<R>,
  opts: { concurrency: number; now: () => number; deadlineAt: number },
): Promise<({ started: true; value: R } | { started: false })[]> {
  const ABANDONED = Symbol('abandoned')
  const raced = await runBounded<T, R | typeof ABANDONED>(items, async (item, i) => {
    const remaining = opts.deadlineAt - opts.now()
    if (remaining <= 0) return ABANDONED
    // No (or an absurdly far) deadline: nothing to race. setTimeout would clamp such a delay to 1 ms.
    if (remaining > 2_000_000_000) return worker(item, i)
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<typeof ABANDONED>((resolve) => { timer = setTimeout(() => resolve(ABANDONED), remaining) })
    const work = worker(item, i)
    work.catch(() => {}) // a rejection after abandonment must not surface as unhandled
    try {
      return await Promise.race([work, timeout])
    } finally {
      clearTimeout(timer)
    }
  }, opts)
  return raced.map((r) => (r.started && r.value !== ABANDONED ? { started: true as const, value: r.value as R } : { started: false as const }))
}
