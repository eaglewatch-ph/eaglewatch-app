'use server'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import type { CardData } from '@/lib/dashboard/types'
import { loadOutGuards } from '@/lib/movements/tracker-data'
import { groupByReturnDate, upcomingReturns } from '@/lib/movements/return-groups'
import { bucketOutGuards, daysOverdue, daysUntil } from '@/app/dashboard/admin/deployment/guard-movement/tracker/bucket'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { addDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { Row } from '@/lib/movements/types'

const TRACKER_HREF = '/dashboard/admin/deployment/guard-movement/tracker'

// Flattened, string-only export row — serializable across the Server→Client
// boundary into CardExportMenu (string-key ColumnDefs only).
export type OutGuardExportRow = {
  guard_name: string
  guard_code: string
  detachment: string
  status_label: string
  out_since: string
  expected_return: string
  bucket: string
  days: string
}

export type OutGuardsCardData = {
  card: CardData
  /** Tracker-mirror bucket counts (chip row). */
  chips: {
    returningToday: number
    onLeave: number
    overdue: number
    noticeSent: number
    discipline: number
  }
  /** Return-timeline counts (date-derived from expected_return). */
  timeline: {
    overdue: number
    today: number
    tomorrow: number
    thisWeek: number
    later: number
    noDate: number
  }
  exportRows: OutGuardExportRow[]
}

const BUCKET_LABELS = {
  returningToday: 'Returning Today',
  onLeave: 'On Leave',
  overdue: 'Needs action',
  noticeSent: 'AWOL Notice Sent',
  discipline: 'Discipline and return requests',
} as const

// bucket -> the tracker's ?group= key (tracker/TrackerTabContent.tsx GROUPS)
const TRACKER_GROUP_KEYS = {
  returningToday: 'returning-today',
  onLeave: 'on-leave',
  overdue: 'needs-action',
  noticeSent: 'notice-sent',
  discipline: 'discipline',
} as const

function statusLabel(r: Row): string {
  return MOVEMENT_LABEL[r.movement_type as keyof typeof MOVEMENT_LABEL] ?? r.movement_type
}

/** 'Today' / 'Tomorrow' / 'Jul 16' — date-only render anchored to noon UTC
 *  (same calendar day in every zone; lint:tz-approved pattern). */
function returnChip(expectedReturn: string | null, today: string, tomorrow: string): string {
  if (!expectedReturn) return ''
  if (expectedReturn === today) return 'Today'
  if (expectedReturn === tomorrow) return 'Tomorrow'
  return new Date(expectedReturn + 'T12:00:00Z')
    .toLocaleDateString('en-PH', { month: 'short', day: 'numeric', timeZone: 'UTC' })
}

export async function getOutGuardsCardData(): Promise<OutGuardsCardData> {
  await requireAdmin()
  const supabase = await createClient()

  const { rows, overdueGuardIds } = await loadOutGuards(supabase, { lean: true })
  const today = getRequestTodayPHT()
  const tomorrow = addDaysPHT(today, 1)

  const buckets = bucketOutGuards(rows, overdueGuardIds, today)
  const groups = groupByReturnDate(rows, today)

  // Bucket label per guard for the CSV export (each guard is in exactly one).
  const bucketByGuard = new Map<string, string>()
  for (const key of Object.keys(BUCKET_LABELS) as Array<keyof typeof BUCKET_LABELS>) {
    for (const r of buckets[key]) bucketByGuard.set(r.guard_id, BUCKET_LABELS[key])
  }

  // The tracker opens on Needs action, so a guard-specific link names the group the guard sits in.
  const groupKeyByGuard = new Map<string, string>()
  for (const [bucket, key] of Object.entries(TRACKER_GROUP_KEYS) as Array<[keyof typeof TRACKER_GROUP_KEYS, string]>) {
    for (const r of buckets[bucket]) groupKeyByGuard.set(r.guard_id, key)
  }
  const groupParam = (guardId: string) => (groupKeyByGuard.has(guardId) ? `&group=${groupKeyByGuard.get(guardId)}` : '')

  // Severity keys on the actionable signal — the Overdue bucket — NOT the
  // total (Discipline is steady-state and would pin the card red forever).
  const overdueCount = buckets.overdue.length
  const severity: CardData['severity'] = overdueCount >= 5 ? 'danger' : overdueCount >= 1 ? 'warn' : 'ok'

  const card: CardData = {
    heroNum: rows.length,
    severity,
    items: upcomingReturns(groups).slice(0, 6).map((r) => ({
      id: r.guard_id,
      name: r.guard_name,
      subText: `${statusLabel(r)} · ${r.detachment_name}`,
      rightLabel: returnChip(r.expected_return, today, tomorrow),
      href: `${TRACKER_HREF}?q=${encodeURIComponent(r.guard_code || r.guard_name)}${groupParam(r.guard_id)}`,
    })),
    asOfMs: Date.now(),
    viewAllHref: TRACKER_HREF,
    emptyMessage: 'No guards are out.',
  }

  const exportRows: OutGuardExportRow[] = rows.map((r) => {
    const over = daysOverdue(r.expected_return, today)
    const until = daysUntil(r.expected_return, today)
    return {
      guard_name: r.guard_name,
      guard_code: r.guard_code,
      detachment: r.detachment_name,
      status_label: statusLabel(r),
      out_since: r.out_since ?? r.effective_date ?? '',
      expected_return: r.expected_return ?? '',
      bucket: bucketByGuard.get(r.guard_id) ?? '',
      days: over !== null ? `${over}d overdue` : until !== null ? `in ${until}d` : '',
    }
  })

  return {
    card,
    chips: {
      returningToday: buckets.returningToday.length,
      onLeave: buckets.onLeave.length,
      overdue: overdueCount,
      noticeSent: buckets.noticeSent.length,
      discipline: buckets.discipline.length,
    },
    timeline: {
      overdue: groups.overdue.length,
      today: groups.today.length,
      tomorrow: groups.tomorrow.length,
      thisWeek: groups.thisWeek.length,
      later: groups.later.length,
      noDate: groups.noDate.length,
    },
    exportRows,
  }
}
