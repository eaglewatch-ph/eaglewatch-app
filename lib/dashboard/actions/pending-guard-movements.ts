// lib/dashboard/actions/pending-guard-movements.ts
'use server'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import type { CardData } from '@/lib/dashboard/types'

// "Pending guard movements" = guard_movement_reports rows still awaiting
// admin acknowledgement (review_status = 'pending'). Admin-initiated
// movements never sit here — both the app path (lib/movements/submit.ts
// audience=admin) and the DB trigger (enforce_admin_movement_acked_tr in
// migration 20260524_auto_ack_admin_movements.sql) auto-flip those to
// 'acknowledged' on INSERT. So filtering on review_status='pending' is
// already the right "needs admin attention" set.
export async function getPendingGuardMovementsData(): Promise<CardData> {
  await requireAdmin()
  const supabase = await createClient()

  // FK column on guard_movement_reports is `guard_id` (migration 032).
  // Disambiguate the employees embed explicitly per the PostgREST
  // junction-table convention.
  const [countResult, topResult] = await Promise.all([
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('guard_movement_reports')
      .select('id', { count: 'exact', head: true })
      .eq('review_status', 'pending'),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('guard_movement_reports')
      .select(`id, movement_type, effective_date, created_at, guard:employees!guard_id(full_name, guard_code)`)
      .eq('review_status', 'pending')
      .order('created_at', { ascending: true })
      .limit(3),
  ])

  if (countResult.error) throw new Error(`Pending guard movements count failed: ${countResult.error.message}`)
  if (topResult.error) throw new Error(`Pending guard movements top-3 failed: ${topResult.error.message}`)

  const total = countResult.count ?? 0
  const top = topResult.data ?? []

  const severity: CardData['severity'] =
    total >= 10 ? 'danger' :
    total >= 5  ? 'warn'   : 'ok'

  const nowMs = Date.now()

  return {
    heroNum: total,
    severity,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    items: top.map((r: any) => {
      const label = MOVEMENT_LABEL[r.movement_type] ?? r.movement_type
      const age = ageLabel(nowMs - new Date(r.created_at).getTime())
      return {
        id: r.id,
        name: r.guard?.full_name ?? '—',
        subText: `${label} · ${age}`,
        href: `/dashboard/admin/deployment/guard-movement/records?ack=false`,
      }
    }),
    asOfMs: nowMs,
    viewAllHref: '/dashboard/admin/deployment/guard-movement/records?ack=false',
    emptyMessage: 'No pending guard movements.',
  }
}

function ageLabel(ms: number): string {
  if (ms < 0) return 'just now'
  const mins = Math.floor(ms / 60_000)
  if (mins < 60) return `${mins}m ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  return `${days}d ago`
}
