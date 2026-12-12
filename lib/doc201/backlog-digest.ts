// lib/doc201/backlog-digest.ts
// Pure message builders for the weekly per-detachment 201 standing-backlog
// digest. No I/O.
//
// ── Why this exists (2026-08-18 adoption audit) ────────────────────────────
// The daily document reminder sweep detects TIER CROSSINGS.
// crossedReminderTiers fires a document's "expired" tier once, ever, and
// stamps reminded_thresholds so it never fires again. Combined with the July
// 2026 flood bulk-stamp, 6,011 of 6,012 expired documents had already burned
// their one and only alert — exactly ONE document in the company could still
// nudge anybody. So the daily digest only ever announces the ~150-250
// documents that newly lapse around each import, and the standing backlog is
// silent by construction.
//
// This digest is the structural fix: a weekly STANDING PICTURE, no ledger, no
// crossing detection. Every Monday it restates the current position for each
// detachment — the same relationship the weekly Guard Fatigue supervisor
// digest has to its daily admin alert.
//
// ── One line per GUARD, not per document ──────────────────────────────────
// UP-Ayala TechnoHub alone carries 601 expired documents across 155 guards.
// A document-per-line body is unreadable there, and it also misdescribes the
// work: a supervisor chases a person once and collects everything that person
// owes, so the guard is the unit and their documents are the detail.
//
// Bodies use the shared digest wire format (`— Group —` headers, `Name —
// detail — timing` rows, an `…and N more` tail) because both renderers
// already parse it: renderSupervisorEmailBody turns it into line-by-line HTML
// and parseDigestBody/DigestBody into the structured in-app card.

import { formatTenure } from '@/lib/tenure'
import {
  DOC201_GRID_KEYS,
  DOC201_LESC_KEY,
  DOC201_GRID_SHORT_LABELS,
  DOC201_SEVERE_OVERDUE_DAYS,
  type Doc201GridKey,
} from './expiry'
import { daysBetween } from './import-reminder'

/** Guards listed per detachment before the body truncates. Overflow surfaces
 *  as an `…and N more guards` tail. One line each, so this is also the line
 *  budget. */
export const BACKLOG_GUARD_CAP = 25

/** Documents named inline before a guard's list is summarised. Five of seven
 *  types is the point where naming them stops helping — "everything" is the
 *  real message. */
const DOC_NAME_CAP = 4

/** One overdue document, already scoped to active staff with no pending
 *  renewal. `detachmentId` null = unassigned, which has no supervisor to
 *  route to and is dropped by the builder. */
export type BacklogRow = {
  employeeId: string
  guardName: string
  detachmentId: string | null
  docKey: Doc201GridKey
  /** YYYY-MM-DD, in the past. */
  expiryDate: string
}

export type BacklogDigest = {
  title: string
  body: string
  /** Overdue documents at this detachment (all of them, not just the shown). */
  docs: number
  /** Distinct guards carrying them. */
  guards: number
  /** Days overdue of the oldest document. */
  oldestDays: number
}

/** This detachment's expired-document count at two points in time, both
 *  measured by `doc201_expired_backlog_by_detachment`. Deliberately BOTH from
 *  the RPC rather than pairing an RPC "then" with this module's own row count
 *  for "now": the two are computed differently at the edges (the RPC can
 *  reconstruct documents that have since been renewed away), so mixing them
 *  would yield a delta neither number supports. */
export type BacklogTrend = { prev: number; current: number }

/** Days back the trend window looks. A rolling window rather than
 *  month-to-date, because this digest fires every Monday: a month-to-date
 *  delta would read as ~zero on the first Monday of a month and a full month
 *  on the last, which makes week-to-week comparison meaningless. */
export const BACKLOG_TREND_DAYS = 30

/**
 * `Trend: 627 expired — up 104 in the last 30 days`
 *
 * The `Trend: ` prefix is the wire format parse-digest.ts keys on; without a
 * kind of its own, this line's " — " would make it parse as a guard row.
 * Returns null when there is nothing to say (no trend data, or a first run
 * where both endpoints are equal AND zero).
 */
export function backlogTrendLine(t: BacklogTrend | undefined | null): string | null {
  if (!t) return null
  const delta = t.current - t.prev
  const head = `${t.current.toLocaleString('en-PH')} expired`
  if (delta === 0) return `Trend: ${head} — unchanged in the last ${BACKLOG_TREND_DAYS} days`
  const dir = delta > 0 ? 'up' : 'down'
  return `Trend: ${head} — ${dir} ${Math.abs(delta).toLocaleString('en-PH')} in the last ${BACKLOG_TREND_DAYS} days`
}

/** `Licences: 3 expired — see the Licences list` — parse-digest.ts keys on the `Licences: <n> expired` prefix (its own item kind, linked by
 *  the inbox and the email). The guards themselves are NOT listed: the licence notices chase them. */
export function backlogLicencesLine(n: number): string {
  return `Licences: ${n} expired — see the Licences list`
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

/**
 * "142 days overdue" / "2y 6m overdue".
 *
 * Raw days stay legible for about a quarter; past that they stop meaning
 * anything (nobody reads 4,042 as eleven years). Same 90-day handover and the
 * same formatTenure reuse as the roster's red document lines, so both
 * surfaces describe one lapse the same way.
 */
export function overdueLabel(expiryDate: string, today: string): string {
  const days = daysBetween(expiryDate, today)
  if (days <= 90) return `${plural(days, 'day')} overdue`
  return `${formatTenure(expiryDate, today) ?? `${days} days`} overdue`
}

type GuardEntry = {
  employeeId: string
  guardName: string
  docKeys: Doc201GridKey[]
  /** Oldest expiry across this guard's overdue documents. */
  worstExpiry: string
  docs: number
}

/** `NBI, Barangay, Drug Test +2 more` — canonical grid order, so two guards
 *  with the same documents always read identically. */
function docList(keys: Doc201GridKey[]): string {
  const ordered = DOC201_GRID_KEYS.filter((k) => keys.includes(k))
  const named = ordered.slice(0, DOC_NAME_CAP).map((k) => DOC201_GRID_SHORT_LABELS[k])
  const rest = ordered.length - named.length
  return rest > 0 ? `${named.join(', ')} +${rest} more` : named.join(', ')
}

/** `Dela Cruz, Juan M. — NBI, Barangay (2 documents) — worst 2y 6m overdue` */
export function backlogLine(g: GuardEntry, today: string): string {
  const docs = g.docs > 1 ? `${docList(g.docKeys)} (${plural(g.docs, 'document')})` : docList(g.docKeys)
  return `${g.guardName} — ${docs} — worst ${overdueLabel(g.worstExpiry, today)}`
}

/** Fold rows into one entry per guard, worst lapse first. */
function foldGuards(rows: BacklogRow[]): GuardEntry[] {
  const byGuard = new Map<string, GuardEntry>()
  for (const r of rows) {
    const g = byGuard.get(r.employeeId)
    if (!g) {
      byGuard.set(r.employeeId, {
        employeeId: r.employeeId,
        guardName: r.guardName,
        docKeys: [r.docKey],
        worstExpiry: r.expiryDate,
        docs: 1,
      })
      continue
    }
    if (!g.docKeys.includes(r.docKey)) g.docKeys.push(r.docKey)
    if (r.expiryDate < g.worstExpiry) g.worstExpiry = r.expiryDate
    g.docs++
  }
  return [...byGuard.values()].sort((a, b) =>
    a.worstExpiry === b.worstExpiry
      ? a.guardName.localeCompare(b.guardName)
      : a.worstExpiry.localeCompare(b.worstExpiry))
}

/**
 * One weekly digest per detachment that carries any expired 201 document.
 *
 * TWO folds over a detachment's rows (Fable F6). The HEADLINE (distinct guards, documents, oldest) counts every row, licences included.
 * Everything else — bands, per-guard lines, BACKLOG_GUARD_CAP, band header counts, `worst …` labels and the `…and N more guards` tail — is
 * built from the NON-licence rows only, so a guard's band and worst label come from their other documents and a licence-only guard takes no
 * slot. The licences appear as ONE count line after the bands and before the tail (the licence notices own the per-guard chase).
 *
 * Two bands, split on DOC201_SEVERE_OVERDUE_DAYS — the same 365-day line the
 * severe-cohort anomaly uses. A document dead over a year is a procurement
 * problem the supervisor has to escalate; one dead three weeks is an ordinary
 * chase. A flat list buries that difference, and at the worst sites the
 * over-a-year band is the larger of the two.
 */
export function buildSupervisorBacklogDigests(
  rows: BacklogRow[],
  today: string,
  /** Per-detachment backlog trend, keyed by detachment id. Optional: a run
   *  whose RPC read failed still sends the digest, just without the trend
   *  line — the chase list is the point, the trend is context. */
  trendByDetachment?: Map<string, BacklogTrend>,
): Map<string, BacklogDigest> {
  const byDet = new Map<string, BacklogRow[]>()
  for (const r of rows) {
    if (!r.detachmentId) continue
    const list = byDet.get(r.detachmentId)
    if (list) list.push(r)
    else byDet.set(r.detachmentId, [r])
  }

  const out = new Map<string, BacklogDigest>()
  for (const [detId, group] of byDet) {
    // Fold 1: every row, for the headline.
    const everyone = foldGuards(group)
    const docs = group.length
    const oldestDays = daysBetween(everyone[0].worstExpiry, today)

    const title =
      `${plural(everyone.length, 'guard')} with expired 201 documents `
      + `(${plural(docs, 'document')}, oldest ${overdueLabel(everyone[0].worstExpiry, today)})`

    // Fold 2: the non-licence rows, for everything the body lists.
    const guards = foldGuards(group.filter((r) => r.docKey !== DOC201_LESC_KEY))
    const licenceGuards = new Set(group.filter((r) => r.docKey === DOC201_LESC_KEY).map((r) => r.employeeId)).size

    // Truncation walks the whole detachment in chase order, so the cap always
    // falls on the least-overdue guards rather than on whichever band happens
    // to print last.
    const shown = new Set(guards.slice(0, BACKLOG_GUARD_CAP).map((g) => g.employeeId))
    const severe = guards.filter((g) => daysBetween(g.worstExpiry, today) >= DOC201_SEVERE_OVERDUE_DAYS)
    const recent = guards.filter((g) => daysBetween(g.worstExpiry, today) < DOC201_SEVERE_OVERDUE_DAYS)

    const lines: string[] = []
    for (const [label, band] of [
      ['Over a year overdue', severe],
      ['Under a year', recent],
    ] as [string, GuardEntry[]][]) {
      const take = band.filter((g) => shown.has(g.employeeId))
      // Header written only once at least one of its rows fits, so a
      // truncated body never ends on a dangling header. The count is the
      // WHOLE band, including guards the cap hid.
      if (take.length === 0) continue
      lines.push(`— ${label} (${plural(band.length, 'guard')}) —`)
      for (const g of take) lines.push(backlogLine(g, today))
    }

    // Body carries ONLY headers, rows, the optional leading `Trend:` line, the
    // licence count line and the overflow tail. parseDigestBody splits any OTHER line on ' — ' and
    // renders it as a document row, so a closing "what to do next" sentence
    // would surface as a fake guard — the call to action belongs in the
    // notification's href, not its body. The trend line is safe only because
    // parse-digest.ts now matches its `Trend: ` prefix before that split.
    const hidden = guards.length - shown.size
    const trendLine = backlogTrendLine(trendByDetachment?.get(detId))
    const body = [
      ...(trendLine ? [trendLine] : []),
      ...lines,
      ...(licenceGuards > 0 ? [backlogLicencesLine(licenceGuards)] : []),
      ...(hidden > 0 ? [`…and ${plural(hidden, 'more guard')}`] : []),
    ].join('\n')

    out.set(detId, { title, body, docs, guards: everyone.length, oldestDays })
  }
  return out
}
