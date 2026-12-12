import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { THRESHOLDS } from '../thresholds'

type RequestRow = {
  status: string
  filed_at: string
  start_date: string
}

/**
 * Pure classifier: given a guard_request row and the current epoch-ms,
 * returns whether the request is overdue, near its deadline, or neither.
 *
 * - 'overdue'       — filed_at is older than THRESHOLDS.requestOverdueDays days
 * - 'near_deadline' — not overdue, but start_date is within the next
 *                     THRESHOLDS.requestNearDeadlineHours hours (covers
 *                     imminent AND just-passed start dates)
 * - 'none'          — fresh pending/flagged with a distant start, or non-actionable status
 */
export function classifyRequest(
  row: RequestRow,
  nowMs: number,
): 'overdue' | 'near_deadline' | 'none' {
  if (row.status !== 'pending' && row.status !== 'flagged') return 'none'

  // Overdue check: filed_at is more than requestOverdueDays days ago
  const overdueThresholdMs = THRESHOLDS.requestOverdueDays * 86_400_000
  if (nowMs - Date.parse(row.filed_at) >= overdueThresholdMs) return 'overdue'

  // Near-deadline check: start_date (PHT midnight) is within requestNearDeadlineHours hours
  // Interpret start_date as PHT (UTC+8) midnight
  const deadlineMs = Date.parse(row.start_date + 'T00:00:00+08:00')
  const nearDeadlineThresholdMs = THRESHOLDS.requestNearDeadlineHours * 3_600_000
  if (deadlineMs - nowMs <= nearDeadlineThresholdMs) return 'near_deadline'

  return 'none'
}

// ---------------------------------------------------------------------------
// AnomalyRule
// ---------------------------------------------------------------------------

/** Chunk an array into sub-arrays of at most `size` items. */
function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size))
  return out
}

export const requestsRule: AnomalyRule = {
  key: 'requests-overdue',
  label: 'Requests pending too long',
  classification: 'deployment',

  async compute({ supabase }): Promise<AnomalyResult> {
    // Fetch all pending/flagged requests
    const { data: rows, error } = await (supabase as any)
      .from('guard_requests')
      .select('id, request_type, subject_guard_id, detachment_id, status, filed_at, start_date')
      .in('status', ['pending', 'flagged'])

    if (error) {
      return {
        key: 'requests-overdue',
        label: 'Requests pending too long',
        classification: 'deployment',
        count: 0,
        severity: 'ok',
        items: [],
        drillHref: '/dashboard/admin/deployment/guard-request?status=pending',
        unavailable: true,
      }
    }

    const nowMs = Date.now()

    // Classify each row
    type ClassifiedRow = {
      id: string
      request_type: string
      subject_guard_id: string
      detachment_id: string | null
      status: string
      filed_at: string
      start_date: string
      classification: 'overdue' | 'near_deadline'
    }

    const flagged: ClassifiedRow[] = []
    for (const row of rows ?? []) {
      const result = classifyRequest(row, nowMs)
      if (result !== 'none') {
        flagged.push({ ...row, classification: result })
      }
    }

    if (flagged.length === 0) {
      return {
        key: 'requests-overdue',
        label: 'Requests pending too long',
        classification: 'deployment',
        count: 0,
        severity: 'ok',
        items: [],
        drillHref: '/dashboard/admin/deployment/guard-request?status=pending',
      }
    }

    // Batch-resolve guard names (≤50 per query)
    const guardIds = [...new Set(flagged.map((r) => r.subject_guard_id).filter(Boolean))]
    const guardMap = new Map<string, string>()
    for (const ids of chunk(guardIds, 50)) {
      const { data: guards } = await (supabase as any)
        .from('employees')
        .select('id, full_name')
        .in('id', ids)
      for (const g of guards ?? []) guardMap.set(g.id, g.full_name)
    }

    // Batch-resolve detachment names (≤50 per query)
    const detIds = [...new Set(flagged.map((r) => r.detachment_id).filter(Boolean))]
    const detMap = new Map<string, string>()
    for (const ids of chunk(detIds, 50)) {
      const { data: dets } = await (supabase as any)
        .from('detachments')
        .select('id, name')
        .in('id', ids)
      for (const d of dets ?? []) detMap.set(d.id, d.name)
    }

    // Build AnomalyItem[]
    const items: AnomalyItem[] = flagged.map((row) => {
      const guardName = guardMap.get(row.subject_guard_id) ?? 'Guard'
      const detName = detMap.get(row.detachment_id ?? '') ?? 'Unknown detachment'
      const isOverdue = row.classification === 'overdue'
      return {
        id: row.id,
        name: guardName,
        subText: `${row.request_type} · ${isOverdue ? 'overdue' : 'due <24h'} · ${detName}`,
        href: `/dashboard/admin/deployment/guard-request?focus=${row.id}`,
        severity: isOverdue ? 'danger' : 'warn',
      }
    })

    // Overall severity = worst of items
    const hasOverdue = items.some((i) => i.severity === 'danger')
    const severity = hasOverdue ? 'danger' : 'warn'

    return {
      key: 'requests-overdue',
      label: 'Requests pending too long',
      classification: 'deployment',
      count: items.length,
      severity,
      items,
      drillHref: '/dashboard/admin/deployment/guard-request?status=pending',
    }
  },
}
