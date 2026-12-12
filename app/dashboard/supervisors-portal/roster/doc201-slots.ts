// Pure per-guard bucketing of 201 document records for the roster.
//
// Extracted from page.tsx (which previously did this inline and discarded
// ok-state docs) so it can be tested, and widened to also emit the ok docs,
// the types with no record at all, and the nearest upcoming expiry.
//
// Timezone-explicit: the caller passes today's PHT date. DATE-derived labels
// for the ALWAYS-RENDERED lines (expired/expiring) are pre-formatted here so
// the client renders hydration-stable plain data; the ok docs ship RAW dates
// and are formatted client-side on popover open, which keeps the roster
// payload small.
//
// Every bucket identifies its doc by `key`, never by display label — the doc
// name is a static map lookup consumers do themselves (DOC201_GRID_SHORT_LABELS),
// so nothing downstream has to parse a label back into an identity.
import { classifyExpiry, DOC201_DOC_KEYS, type Doc201DocKey, type Doc201GridKey } from '@/lib/doc201/expiry'
import { diffDaysPHT } from '@/lib/datetime/pht'
import { formatShortDate } from '@/lib/supervisors-portal/service-record'
import { formatDoc201Overdue, formatDoc201DueIn } from './doc201-lines'
import type { GuardRow } from './types'

export type Doc201SlotRecord = {
  employeeId: string
  docKey: Doc201GridKey
  expiryDate: string
  /**
   * Live pending-renewal marker on the record (mirrors `Doc201Record` in
   * portal-rows.ts). A doc with a pending renewal submission is genuinely
   * on file — it counts toward `missing` below — but is NOT chased: it's
   * excluded from `expired` / `expiring` / `ok` / `soonestDays` and lands
   * in `pending` instead, so the same doc is never double-reported as both
   * a plain ok date and a pending one.
   */
  pendingRenewalId?: string | null
}

export type Doc201Slots = {
  expired: GuardRow['doc201Expired']
  expiring: GuardRow['doc201Expiring']
  ok: GuardRow['doc201Ok']
  missing: GuardRow['doc201Missing']
  pending: GuardRow['doc201Pending']
  soonestDays: GuardRow['doc201SoonestDays']
}

function emptySlots(): Doc201Slots {
  return { expired: [], expiring: [], ok: [], missing: [], pending: [], soonestDays: null }
}

/**
 * Bucket every record into per-guard slots. Guards absent from `records`
 * are absent from the returned map — callers default to empty arrays.
 *
 * Callers should pass ALL records for the guard set (not pre-filtered to
 * exclude pending renewals) — `missing` needs to see every record to know a
 * doc type is genuinely on file, and `pending` is derived here rather than
 * by the caller (see `Doc201SlotRecord.pendingRenewalId`).
 */
export function buildDoc201Slots(
  records: Doc201SlotRecord[],
  today: string,
): Map<string, Doc201Slots> {
  const out = new Map<string, Doc201Slots>()
  const seenKeys = new Map<string, Set<string>>()
  const pendingKeys = new Map<string, Set<string>>()

  for (const r of records) {
    const slots = out.get(r.employeeId) ?? emptySlots()
    out.set(r.employeeId, slots)

    // A doc type is "on file" (not missing) the moment ANY record exists for
    // it, pending renewal or not — track this before the pending skip below.
    const keys = seenKeys.get(r.employeeId) ?? new Set<string>()
    keys.add(r.docKey)
    seenKeys.set(r.employeeId, keys)

    // Pending-renewal records are excluded from expired/expiring/ok/
    // soonestDays: they're not chased. They're collected by doc key instead,
    // so consumers render them as their own "renewal pending" state without
    // double-reporting the same doc as a plain ok date.
    if (r.pendingRenewalId) {
      const pk = pendingKeys.get(r.employeeId) ?? new Set<string>()
      pk.add(r.docKey)
      pendingKeys.set(r.employeeId, pk)
      continue
    }

    const state = classifyExpiry(r.expiryDate, today)
    const key = r.docKey as Doc201DocKey
    const expiryLabel = formatShortDate(r.expiryDate) ?? r.expiryDate

    if (state === 'expired') {
      const daysOverdue = -diffDaysPHT(today, r.expiryDate) // diff is negative for past dates
      slots.expired.push({
        key,
        expiryLabel,
        daysOverdue,
        overdueLabel: formatDoc201Overdue(daysOverdue, r.expiryDate, today),
      })
      continue
    }

    // Not lapsed — feeds the soonest-upcoming sort regardless of whether it
    // falls inside the 30-day expiring window.
    const daysLeft = diffDaysPHT(today, r.expiryDate) // positive = future
    if (slots.soonestDays === null || daysLeft < slots.soonestDays) {
      slots.soonestDays = daysLeft
    }

    if (state === 'expiring') {
      slots.expiring.push({ key, expiryLabel, daysLeft, dueLabel: formatDoc201DueIn(daysLeft) })
    } else {
      slots.ok.push({ key, expiry: r.expiryDate })
    }
  }

  for (const [employeeId, slots] of out) {
    slots.expired.sort((a, b) => b.daysOverdue - a.daysOverdue)
    slots.expiring.sort((a, b) => a.daysLeft - b.daysLeft)
    const keys = seenKeys.get(employeeId) ?? new Set<string>()
    slots.missing = DOC201_DOC_KEYS.filter((k) => !keys.has(k))
    // Canonical doc order, deduped — a guard with two pending records of the
    // same type occupies one slot, not two.
    const pk = pendingKeys.get(employeeId) ?? new Set<string>()
    slots.pending = DOC201_DOC_KEYS.filter((k) => pk.has(k))
  }

  return out
}
