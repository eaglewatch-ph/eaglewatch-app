// lib/doc201/guard-summary.ts
//
// Pure per-guard 201-lapse summary for the movement/request quick-file
// modal's callout (PR2 of "201 Chase Tools"). Dependency-free besides the
// existing 201 formatters + timezone-explicit (the caller passes today's PHT
// date) so it's safe to unit test and to call from a server action without
// dragging Supabase or React along.
import { classifyExpiry, DOC201_GRID_SHORT_LABELS, type Doc201GridKey } from './expiry'
import { diffDaysPHT } from '@/lib/datetime/pht'
import {
  formatDoc201Overdue,
  formatDoc201DueIn,
} from '@/app/dashboard/supervisors-portal/roster/doc201-lines'

/**
 * Input record shape. Matches `Doc201Record` in portal-rows.ts:
 * `docKey: Doc201GridKey`, which also admits the synthetic 'lesc' key (the
 * security-licence pseudo-doc built by `lescRecords()`). This callout's
 * caller (`getGuardDoc201Summary` in `components/quick-file/doc201-actions.ts`)
 * spreads `lescRecords()` output alongside `getDoc201Records()` output at its
 * own call site, same as the three sibling portal surfaces (the employee
 * Documents tab, the admin expiring-files overview, and the supervisor
 * expiring-files page) — so this type stays at the wider grid key
 * deliberately. A lapsed licence surfaces exactly like any other lapsed doc,
 * not silently dropped by an overly-narrow type.
 */
export type GuardDoc201Record = {
  docKey: Doc201GridKey
  expiryDate: string
  /**
   * Live pending-renewal marker (mirrors `Doc201SlotRecord` in
   * doc201-slots.ts / `Doc201Record` in portal-rows.ts). A doc whose renewal
   * has already been submitted by a supervisor and is awaiting admin
   * verification is genuinely being worked — it must NOT surface in this
   * callout, or the modal chases the supervisor for something they already
   * filed. Matches the exclusion `buildDoc201Slots` applies for the roster;
   * unlike that function, this callout has no "renewal pending" UI of its
   * own, so a plain skip (no separate `pending` list) is correct here.
   */
  pendingRenewalId?: string | null
}

export type GuardDoc201Line = { label: string; detail: string }
export type GuardDoc201Summary = {
  expired: GuardDoc201Line[]
  expiring: GuardDoc201Line[]
}

/**
 * Buckets one guard's 201 records into expired / expiring-soon lines for the
 * filing-time callout. Docs in the 'ok' state and docs with a pending
 * renewal submission are both omitted — the caller renders nothing when both
 * arrays come back empty.
 */
export function buildGuardDoc201Summary(
  records: GuardDoc201Record[],
  today: string,
): GuardDoc201Summary {
  const expired: (GuardDoc201Line & { days: number })[] = []
  const expiring: (GuardDoc201Line & { days: number })[] = []

  for (const r of records) {
    if (r.pendingRenewalId) continue

    const state = classifyExpiry(r.expiryDate, today)
    if (state === 'ok') continue
    const label = DOC201_GRID_SHORT_LABELS[r.docKey]
    if (state === 'expired') {
      const daysOverdue = -diffDaysPHT(today, r.expiryDate) // diff is negative for past dates
      expired.push({ label, detail: formatDoc201Overdue(daysOverdue, r.expiryDate, today), days: daysOverdue })
    } else {
      const daysLeft = diffDaysPHT(today, r.expiryDate) // positive = future
      expiring.push({ label, detail: formatDoc201DueIn(daysLeft), days: daysLeft })
    }
  }

  expired.sort((a, b) => b.days - a.days)
  expiring.sort((a, b) => a.days - b.days)
  return {
    expired: expired.map(({ label, detail }) => ({ label, detail })),
    expiring: expiring.map(({ label, detail }) => ({ label, detail })),
  }
}
