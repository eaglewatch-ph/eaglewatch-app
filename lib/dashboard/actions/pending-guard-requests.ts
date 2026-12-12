// lib/dashboard/actions/pending-guard-requests.ts
'use server'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import type { CardData } from '@/lib/dashboard/types'

export async function getPendingGuardRequestsData(): Promise<CardData> {
  await requireAdmin()
  const supabase = await createClient()

  // PostgREST embed disambiguation: explicit FK column per the codebase
  // convention (24+ junction tables make bare `employees(...)` ambiguous).
  // The actual FK column on guard_requests is `subject_guard_id`.
  const [countResult, topResult] = await Promise.all([
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('guard_requests')
      .select('id', { count: 'exact', head: true })
      .in('status', ['pending', 'flagged']),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('guard_requests')
      .select(`id, request_type, start_date, status, guard:employees!subject_guard_id(full_name, guard_code)`)
      .in('status', ['pending', 'flagged'])
      .order('created_at', { ascending: true })
      .limit(3),
  ])

  if (countResult.error) throw new Error(`Pending guard requests count failed: ${countResult.error.message}`)
  if (topResult.error) throw new Error(`Pending guard requests top-3 failed: ${topResult.error.message}`)
  const total = countResult.count
  const top = topResult.data

  const heroNum = total ?? 0
  const severity: CardData['severity'] =
    heroNum >= 30 ? 'danger' :
    heroNum >= 10 ? 'warn'   : 'ok'

  return {
    heroNum,
    severity,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    items: (top ?? []).map((r: any) => ({
      id: r.id,
      name: r.guard?.full_name ?? '—',
      subText: `${r.request_type} · ${r.start_date ? 'starts ' + r.start_date : 'no start date'}`,
      rightLabel: r.status === 'flagged' ? '⚑' : undefined,
      rightSeverity: r.status === 'flagged' ? 'danger' : 'ok',
      href: `/dashboard/admin/deployment/guard-request/${r.id}`,
    })),
    asOfMs: Date.now(),
    viewAllHref: '/dashboard/admin/deployment/guard-request',
    emptyMessage: 'No pending guard requests.',
  }
}
