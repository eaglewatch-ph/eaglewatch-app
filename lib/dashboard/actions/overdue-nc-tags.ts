// lib/dashboard/actions/overdue-nc-tags.ts
'use server'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { daysOverdue } from '@/lib/non-conforming-tags'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import type { CardData } from '@/lib/dashboard/types'

// "Overdue NC tags" — the server-action variant that returns CardData for
// the V3 admin dashboard `overdue-nc-tags` card. (Historically this mirrored
// a now-removed `OverdueTagsCard` from the retired `/dashboard/overview`
// stub; that card is gone and this action is the sole surface.)
//
// Same definition of "overdue":
//   `resolved_at IS NULL`
//   AND `target_date IS NOT NULL`
//   AND `target_date < today` (PHT)
//
// Top-3 rows show employee name + tag label + days past the target date (the
// `lib/non-conforming-tags.ts:daysOverdue` number, same as the NC tags page's
// "Overdue · Nd" chip), not days since the tag was made.
export async function getOverdueNcTagsData(): Promise<CardData> {
  await requireAdmin()
  const supabase = await createClient()
  const today = getRequestTodayPHT()
  const now = new Date()

  type Row = {
    id: string
    employee_id: string
    target_date: string
    label: { label: string } | null
    employee: { full_name: string | null; guard_code: string | null } | null
  }
  // fetchAllRows pages past PostgREST's 1000-row cap so the hero count
  // (rows.length) and the oldest-first top-3 are computed over every overdue tag.
  const rows = await fetchAllRows<Row>(() => (supabase as any).from('non_conforming_tags')
    .select(`
      id, employee_id, target_date,
      label:non_conforming_tag_labels(label),
      employee:employees(full_name, guard_code)
    `)
    .is('resolved_at', null)
    .not('target_date', 'is', null)
    .lt('target_date', today)
    .order('target_date', { ascending: true })
    .order('id'),
  ).catch((e: any) => { throw new Error(`Overdue NC tags — fetch failed: ${e?.message}`) })

  const total = rows.length
  const severity: CardData['severity'] =
    total >= 10 ? 'danger' :
    total >= 5  ? 'warn'   : 'ok'

  const items = rows.slice(0, 3).map(r => {
    const days = daysOverdue(r.target_date, now)
    const guardName = r.employee?.full_name ?? '—'
    const codeText = r.employee?.guard_code ? ` #${r.employee.guard_code}` : ''
    return {
      id: r.id,
      name: `${guardName}${codeText}`,
      subText: r.label?.label ?? '—',
      rightLabel: `${days}d`,
      rightSeverity: (days >= 14 ? 'danger' : days >= 7 ? 'warn' : 'ok') as CardData['severity'],
      href: `/dashboard/admin/non-conforming-tags/${r.id}`,
    }
  })

  return {
    heroNum: total,
    severity,
    items,
    asOfMs: Date.now(),
    viewAllHref: '/dashboard/admin/non-conforming-tags?status=open',
    emptyMessage: 'No overdue tags. Nice.',
  }
}
