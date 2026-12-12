// lib/dashboard/actions/uniform-releases-pending.ts
'use server'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { EMPLOYEE_IN_PROCESS_STATUSES } from '@/lib/employee-statuses'
import type { CardData } from '@/lib/dashboard/types'

// "Uniform releases pending" — new hires awaiting uniform issuance.
//
// Signal: `employees.latest_uniform_release` (date, migration 015). As of
// Sprint 6 PR2 this column is kept authoritative by the AFTER trigger
// `sync_latest_uniform_release()` on `uniform_releases` — it is set to
// MAX(issued_at) of that employee's line items (NULL when none). So an
// in-process hire with no uniform line items has `latest_uniform_release IS NULL`.
//
// "Pending uniform" =
//   `status IN (EMPLOYEE_IN_PROCESS_STATUSES)`  (new_guard / for_interview / for_ojt,
//   per `lib/employee-statuses.ts`)
//   AND `latest_uniform_release IS NULL`
//
// Top-3 rows sort by `start_date` ASC (oldest in-process hires first, since
// they've been waiting longest) with NULLs last. "Days since hire" is computed
// from `start_date` if available, otherwise from `created_at`.

const STATUS_LABELS: Record<string, string> = {
  new_guard: 'New guard',
  for_interview: 'For interview',
  for_ojt: 'For OJT',
}

const daysSince = (yyyyMmDdOrIso: string | null, todayYmd: string): number | null => {
  if (!yyyyMmDdOrIso) return null
  // Accept both YYYY-MM-DD and ISO strings; normalize to the date portion.
  const dateOnly = yyyyMmDdOrIso.slice(0, 10)
  const a = new Date(`${dateOnly}T12:00:00Z`).getTime()
  const b = new Date(`${todayYmd}T12:00:00Z`).getTime()
  return Math.max(0, Math.round((b - a) / (24 * 60 * 60 * 1000)))
}

export async function getUniformReleasesPendingData(): Promise<CardData> {
  await requireAdmin()
  const supabase = await createClient()
  const today = getRequestTodayPHT()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = await (supabase as any).from('employees')
    .select('id, full_name, guard_code, status, start_date, created_at')
    .in('status', [...EMPLOYEE_IN_PROCESS_STATUSES])
    .is('latest_uniform_release', null)
    .limit(2000)

  if (result.error) throw new Error(`Uniform releases pending — employees fetch failed: ${result.error.message}`)

  type Row = {
    id: string
    full_name: string | null
    guard_code: string | null
    status: string
    start_date: string | null
    created_at: string | null
  }
  const rows = (result.data ?? []) as Row[]

  if (rows.length === 2000) {
    console.warn('[dashboard/uniform-releases-pending] hit 2000-row cap; top-3 ordering may miss the oldest pending row')
  }

  // Sort by start_date ASC (oldest first), NULLs last, then by
  // created_at ASC, then by name for stable ordering.
  const sorted = [...rows].sort((a, b) => {
    const aStart = a.start_date ?? '￿'   // NULLs last
    const bStart = b.start_date ?? '￿'
    if (aStart !== bStart) return aStart < bStart ? -1 : 1
    const aCreated = a.created_at ?? '￿'
    const bCreated = b.created_at ?? '￿'
    if (aCreated !== bCreated) return aCreated < bCreated ? -1 : 1
    return (a.full_name ?? '').localeCompare(b.full_name ?? '')
  })

  const total = sorted.length
  const severity: CardData['severity'] =
    total >= 10 ? 'danger' :
    total >= 5  ? 'warn'   : 'ok'

  const items = sorted.slice(0, 3).map(r => {
    const days = daysSince(r.start_date ?? r.created_at, today)
    const statusLabel = STATUS_LABELS[r.status] ?? r.status
    const codeText = r.guard_code ? ` #${r.guard_code}` : ''
    return {
      id: r.id,
      name: `${r.full_name ?? '—'}${codeText}`,
      subText: statusLabel,
      rightLabel: days != null ? `${days}d` : '—',
      rightSeverity: (days != null && days >= 30 ? 'danger' : days != null && days >= 14 ? 'warn' : 'ok') as CardData['severity'],
      href: `/dashboard/admin/human-resources/employees/${r.id}`,
    }
  })

  return {
    heroNum: total,
    severity,
    items,
    asOfMs: Date.now(),
    // The list page's `?status=` filter accepts a single EmployeeStatus
    // value only (see app/dashboard/admin/human-resources/employees/list/
    // page.tsx — `rosterQuery.eq('status', params.status)`). Since this
    // card counts THREE in-process statuses
    // (`EMPLOYEE_IN_PROCESS_STATUSES` = new_guard / for_interview /
    // for_ojt), linking to `?status=new_guard` would silently hide the
    // for_interview + for_ojt rows that the hero counted. Use the
    // unfiltered list so admin can scan all pipeline hires; the card's
    // viewAllLabel says "all employees" to match.
    viewAllHref: '/dashboard/admin/human-resources/employees/list',
    emptyMessage: 'All new hires have a recorded uniform release.',
  }
}
