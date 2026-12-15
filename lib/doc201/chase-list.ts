// lib/doc201/chase-list.ts
//
// The chase list: ONE row per guard, listing only what that guard actually
// needs. This replaces the three route-split matrices (walk-in / clinic /
// licence) that PR #951 put on every chase sheet.
//
// Why the split had to go — measured on prod 2026-08-27, not estimated:
//   the route split printed 3,141 rows for 1,763 chase guards = 44% of every
//   printed row was a REPEAT of a guard already listed on another route. A
//   supervisor walking a site therefore met the same person up to three times,
//   each time holding one third of the errand. One row per guard says
//   everything about that guard in one place, and 244 of 256 sites then fit on
//   a single page.
//
// The routes are NOT deleted — they survive as an on-screen filter (see
// ./chase-routes.ts, which still owns the key sets and the clinic-only
// history toggle). What changed is that the paper sheet stopped being
// organised by them.
//
// Pure: no Supabase, no React, no next/headers. `GuardDocRow` already carries
// LESC (the loaders merge `employees.license_expiry_date` in via
// `lescRecords()` before calling `buildGuardDocRows`), so nothing here needs
// to know that the security licence is not an `employee_document_records`
// row — a records-only view of the world would print a false "LESC never
// filed" on every guard in the company.

import {
  DOC201_GRID_KEYS, DOC201_GRID_SHORT_LABELS, DOC201_SEVERE_OVERDUE_DAYS,
  type Doc201GridKey,
} from './expiry'
import type { GuardDocRow } from './portal-rows'

/** What kind of job one line on a guard's row is. */
export type Doc201ChaseNeedKind = 'missing' | 'expired' | 'expiring'

/**
 * One actionable document on one guard's row.
 *
 * `tone` is deliberately NOT a restatement of `kind`: an expired document is
 * red only once it is a year or more overdue (`DOC201_SEVERE_OVERDUE_DAYS`),
 * amber below that. So the colour a supervisor sees answers "how bad", while
 * the text answers "what". Never filed is always red — nothing on file at all
 * is the worst state a document can be in.
 */
export interface Doc201ChaseNeed {
  key: Doc201GridKey
  /** Short grid label ("NBI", "Chest PA", "LESC"). */
  label: string
  kind: Doc201ChaseNeedKind
  /** Signed daysUntil (negative = overdue). Null for `missing` — a document
   *  that was never filed has no date to be relative to. */
  days: number | null
  tone: 'red' | 'amber'
  /** Print/screen text: "NEVER FILED" | "142d over" | "due in 12d" | "due today". */
  text: string
}

/** A document on file but awaiting renewal review. Printed muted so the
 *  supervisor knows not to chase it, and never counted as a need. */
export interface Doc201ChasePending {
  key: Doc201GridKey
  label: string
}

export interface Doc201ChaseListRow {
  guard: GuardDocRow['guard']
  /** Actionable documents only, worst-first. Never empty — a guard with
   *  nothing to chase does not get a row at all. */
  needs: Doc201ChaseNeed[]
  /** Awaiting review. Shown, never chased. */
  pending: Doc201ChasePending[]
  /** Documents on file and comfortably in date — the "N ok" reassurance
   *  column. Excludes pending (those have their own line) so the two can
   *  never double-count. */
  okCount: number
  expiredCount: number
  expiringCount: number
  missingCount: number
  /** Most-negative daysUntil among expired needs; 0 when none. */
  worstOverdue: number
  /** Smallest daysUntil among expiring needs; Infinity when none. */
  soonestDue: number
}

export interface Doc201ChaseListCounts {
  expiredDocs: number
  expiringDocs: number
  missingDocs: number
  /** GUARDS with at least one expired / never-filed / due-soon document (a guard with two expired documents adds 2 to `expiredDocs`, 1 here). */
  expiredGuards: number
  missingGuards: number
  expiringGuards: number
  /** Guards with at least one need — i.e. `rows.length`. */
  guards: number
}

/** Grid-key order, so two needs of equal urgency always list in the same
 *  order on every sheet rather than in Object.keys order. */
const GRID_ORDER = new Map<Doc201GridKey, number>(DOC201_GRID_KEYS.map((k, i) => [k, i]))

/** Worst-first inside one guard's row.
 *
 *  Never-filed leads: it is a different instruction ("get a first copy") and
 *  the only state with no date at all. Expired follows, most-overdue first —
 *  which puts every red (≥365d) ahead of every amber without a second rule.
 *  Due-soon trails, soonest first. */
const KIND_RANK: Record<Doc201ChaseNeedKind, number> = { missing: 0, expired: 1, expiring: 2 }

function needText(kind: Doc201ChaseNeedKind, days: number | null): string {
  if (kind === 'missing') return 'NEVER FILED'
  const d = days ?? 0
  if (kind === 'expired') return `${-d}d over`
  if (d === 0) return 'due today'
  return `due in ${d}d`
}

function needTone(kind: Doc201ChaseNeedKind, days: number | null): 'red' | 'amber' {
  if (kind === 'missing') return 'red'
  if (kind === 'expired' && -(days ?? 0) >= DOC201_SEVERE_OVERDUE_DAYS) return 'red'
  return 'amber'
}

function makeNeed(key: Doc201GridKey, kind: Doc201ChaseNeedKind, days: number | null): Doc201ChaseNeed {
  return {
    key,
    label: DOC201_GRID_SHORT_LABELS[key],
    kind,
    days,
    tone: needTone(kind, days),
    text: needText(kind, days),
  }
}

/**
 * Full-roster guard rows → the chase list.
 *
 * A guard earns a row only when they have something actionable: an expired
 * document, one due inside the window, or a required document with nothing on
 * file. Everything else — in-date documents, documents awaiting renewal
 * review — rides along as context (`okCount` / `pending`) but never puts
 * somebody on a chase sheet by itself.
 *
 * `docKeysFilter` is the `?types=` selection (medical-only packs, the on-screen
 * route chips). It narrows which documents can produce a need AND which count
 * as `ok`, so a medical-only sheet's "3 ok" means "3 of the medical documents
 * are fine", never "3 of all eight".
 *
 * Row order is worst-first: hard failures (expired + never filed) descending,
 * then worst overdue, then soonest due, then name. Owner decision 2026-08-27:
 * paper sorts by urgency, not alphabetically — the median site has ~7 chase
 * guards, so finding a name by eye is cheap and leading with the worst case is
 * what makes the sheet actionable.
 */
export function buildChaseListRows(
  rows: readonly GuardDocRow[],
  docKeysFilter?: readonly Doc201GridKey[] | null,
): Doc201ChaseListRow[] {
  const { keys, keySet } = resolveChaseKeys(docKeysFilter)
  const out: Doc201ChaseListRow[] = []
  for (const row of rows) {
    const built = chaseRowFor(row, keys, keySet)
    if (built.needs.length > 0) out.push(built)   // nothing actionable = no row
  }

  out.sort(
    (a, b) =>
      (b.expiredCount + b.missingCount) - (a.expiredCount + a.missingCount) ||
      (a.worstOverdue - b.worstOverdue) ||
      (a.soonestDue - b.soonestDue) ||
      a.guard.fullName.localeCompare(b.guard.fullName),
  )
  return out
}

/** The ?types= selection as the ordered key list + a lookup set (empty / absent = every grid document). */
function resolveChaseKeys(docKeysFilter?: readonly Doc201GridKey[] | null): { keys: readonly Doc201GridKey[]; keySet: Set<Doc201GridKey> } {
  const keys = docKeysFilter && docKeysFilter.length > 0
    ? DOC201_GRID_KEYS.filter((k) => docKeysFilter.includes(k))
    : DOC201_GRID_KEYS
  return { keys, keySet: new Set(keys) }
}

/** One guard's chase facts over the selected documents. `needs` may be EMPTY here: buildChaseListRows drops such a guard (nothing to chase). */
function chaseRowFor(row: GuardDocRow, keys: readonly Doc201GridKey[], keySet: ReadonlySet<Doc201GridKey>): Doc201ChaseListRow {
  const needs: Doc201ChaseNeed[] = []
  const pending: Doc201ChasePending[] = []
  let okCount = 0
  let expiredCount = 0
  let expiringCount = 0
  let worstOverdue = 0
  let soonestDue = Infinity

  for (const key of keys) {
    const cell = row.cells[key]
    if (!cell) continue
    if (cell.pending) {
      pending.push({ key, label: DOC201_GRID_SHORT_LABELS[key] })
      continue
    }
    if (cell.state === 'expired') {
      needs.push(makeNeed(key, 'expired', cell.daysUntil))
      expiredCount += 1
      if (cell.daysUntil < worstOverdue) worstOverdue = cell.daysUntil
    } else if (cell.state === 'expiring') {
      needs.push(makeNeed(key, 'expiring', cell.daysUntil))
      expiringCount += 1
      if (cell.daysUntil < soonestDue) soonestDue = cell.daysUntil
    } else {
      okCount += 1
    }
  }

  // `missingKeys` is already "no DATED record on file" — a pending renewal
  // against an existing record keeps its document OUT of here (it is on
  // file, just under review), and a pending stub against a never-filed
  // document is not fetched by any chase reader, so the guard correctly
  // stays missing. See portal-rows.ts:`missingKeys`.
  const missingKeys = row.missingKeys.filter((k) => keySet.has(k))
  for (const key of missingKeys) needs.push(makeNeed(key, 'missing', null))

  // Pending keys whose record the loader dropped before building the row
  // (loadDetachmentDocRows filters `pendingRenewalId != null` out) reach us
  // only through `pendingKeys`, so union rather than rely on cells alone.
  const seenPending = new Set(pending.map((p) => p.key))
  for (const key of row.pendingKeys) {
    if (!keySet.has(key) || seenPending.has(key)) continue
    pending.push({ key, label: DOC201_GRID_SHORT_LABELS[key] })
  }

  needs.sort(
    (a, b) =>
      KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
      (a.days ?? 0) - (b.days ?? 0) ||
      (GRID_ORDER.get(a.key) ?? 0) - (GRID_ORDER.get(b.key) ?? 0),
  )
  pending.sort((a, b) => (GRID_ORDER.get(a.key) ?? 0) - (GRID_ORDER.get(b.key) ?? 0))

  return {
    guard: row.guard,
    needs,
    pending,
    okCount,
    expiredCount,
    expiringCount,
    missingCount: missingKeys.length,
    worstOverdue,
    soonestDue,
  }
}

/**
 * The guards a chase list selected, in the SAME worst-first order, but back in
 * the `GuardDocRow` shape the on-screen grid renders.
 *
 * The screen renders the guard's cells for the SELECTED documents while the sheet prints only what is
 * actionable, but both must agree on WHO is on the list — otherwise a route
 * chip and the Download-PDF button beside it hand back different populations.
 * Deriving the on-screen set from the printed one is what makes that
 * impossible rather than merely unlikely. (The on-screen grid uses
 * chaseSelectionRows below, which also narrows each row's counters.)
 */
export function chaseGuardRows(
  rows: readonly GuardDocRow[],
  list: readonly Doc201ChaseListRow[],
): GuardDocRow[] {
  const byId = new Map(rows.map((r) => [r.guard.id, r]))
  const out: GuardDocRow[] = []
  for (const l of list) {
    const row = byId.get(l.guard.id)
    if (row) out.push(row)
  }
  return out
}

/**
 * Like chaseGuardRows, but each returned row's counters (expired / expiring / never filed, worst overdue, soonest due, missing and pending
 * keys) are the CHASE LIST's, i.e. computed over the selected documents only. The on-screen grid renders these, so with Drug Test unticked
 * a guard's "2 expired" chip, its urgency sort and its never-filed cells describe the visible columns, never a hidden document. `cells` is
 * left whole (the grid only renders the columns it is handed). With the full key set the result equals chaseGuardRows.
 */
export function chaseSelectionRows(
  rows: readonly GuardDocRow[],
  list: readonly Doc201ChaseListRow[],
): GuardDocRow[] {
  const byId = new Map(rows.map((r) => [r.guard.id, r]))
  const out: GuardDocRow[] = []
  for (const l of list) {
    const row = byId.get(l.guard.id)
    if (!row) continue
    out.push({
      ...row,
      expiredCount: l.expiredCount,
      expiringCount: l.expiringCount,
      worstOverdue: l.worstOverdue,
      soonestDue: l.soonestDue,
      missingKeys: l.needs.filter((n) => n.kind === 'missing').map((n) => n.key),
      missingCount: l.missingCount,
      pendingKeys: l.pending.map((p) => p.key),
    })
  }
  return out
}

/**
 * Headline counts for a chase list.
 *
 * `guards` is simply the row count — which is the whole point of the rewrite.
 * The route-split predecessor had to de-duplicate a Set of guard ids across
 * three sections because the same person appeared in each, and the per-section
 * subtotals summed to 44% more rows than there were people.
 */
export function chaseListTotals(rows: readonly Doc201ChaseListRow[]): Doc201ChaseListCounts {
  const totals: Doc201ChaseListCounts = {
    expiredDocs: 0, expiringDocs: 0, missingDocs: 0, expiredGuards: 0, missingGuards: 0, expiringGuards: 0, guards: rows.length,
  }
  for (const r of rows) {
    totals.expiredDocs += r.expiredCount
    totals.expiringDocs += r.expiringCount
    totals.missingDocs += r.missingCount
    if (r.expiredCount > 0) totals.expiredGuards += 1
    if (r.missingCount > 0) totals.missingGuards += 1
    if (r.expiringCount > 0) totals.expiringGuards += 1
  }
  return totals
}

/** The count line the screen and the Excel print, in one place so they can't word it differently. */
export function chaseCountsLine(counts: Doc201ChaseListCounts): string {
  return (
    `${counts.expiredDocs} expired · ${counts.missingDocs} never filed · ` +
    `${counts.expiringDocs} expiring ≤30d · ${counts.guards} guard${counts.guards === 1 ? '' : 's'}`
  )
}

/** The count line the PDFs print (sheet, pack cover): paper says "not filed" and "due" where the screen and the Excel keep
 *  chaseCountsLine's "never filed" / "expiring" wording. Counts GUARDS first, the document total in brackets (the same as the tiles). */
export function chasePdfCountsLine(counts: Doc201ChaseListCounts): string {
  return (
    `${counts.expiredGuards} guard${counts.expiredGuards === 1 ? '' : 's'} w/ expired (${counts.expiredDocs} docs) · ${counts.missingGuards} not filed (${counts.missingDocs} docs) · ` +
    `${counts.expiringGuards} due ≤30d (${counts.expiringDocs} docs) · ${counts.guards} guard${counts.guards === 1 ? '' : 's'}`
  )
}
