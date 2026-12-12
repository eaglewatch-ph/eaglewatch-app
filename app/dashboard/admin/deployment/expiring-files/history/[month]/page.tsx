// app/dashboard/admin/deployment/expiring-files/history/[month]/page.tsx
//
// The month-end list of outstanding 201 documents (#2048): a past month's Monthly history cell opens here. Same gate as the Overview tab (the layout
// also gates). Reads through the user's own server client, so RLS on the saved rows applies; the live Today status is worked out in SQL for the
// request's PHT date. A bad / pre-list / unsaved month renders its own message, a failed read renders an error; neither is an empty table.

import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { loadMonthEndListPage, parseMonthEndParams, type MonthEndListResult } from '@/lib/doc201/month-end-list'
import MonthEndListTable from './MonthEndListTable'

const EXPIRING_FILES_PATH = '/dashboard/admin/deployment/expiring-files'

export const dynamic = 'force-dynamic'
export const metadata = { title: '201 Files — Month-end list' }

export default async function Page({
  params, searchParams,
}: {
  params: Promise<{ month: string }>
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  await requireAdminSection('deployment') // view gate (redirects if denied); the layout gates too

  const { month } = await params
  const raw = await searchParams
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(raw)) {
    const first = Array.isArray(v) ? v[0] : v
    if (first != null) sp.set(k, first)
  }
  const parsed = parseMonthEndParams(month, sp)
  const today = getRequestTodayPHT()

  let result: MonthEndListResult
  let detachmentLabel = ''
  if ('invalid' in parsed) {
    result = { state: 'no_list', reason: 'invalid' }
  } else {
    const supabase = await createClient()
    result = await loadMonthEndListPage(supabase, parsed.month, parsed.filters, today)
    if (parsed.filters.detachmentId) {
      // The picker's chip text. A failed read leaves the chip on its own fallback: the list itself is unaffected.
      const { data } = await (supabase as any).from('detachments').select('name').eq('id', parsed.filters.detachmentId).maybeSingle()
      detachmentLabel = data?.name ? String(data.name) : ''
    }
  }

  const filters = 'invalid' in parsed ? { docs: null, detachmentId: null, q: '', today: 'all' as const, page: 1 } : parsed.filters
  return (
    <div className="mx-auto max-w-6xl p-4 sm:p-6">
      <MonthEndListTable
        month={'invalid' in parsed ? null : parsed.month}
        result={result}
        filters={filters}
        detachmentLabel={detachmentLabel}
        today={today}
        downloadBase={`${EXPIRING_FILES_PATH}/history/${'invalid' in parsed ? '' : parsed.month}`}
        backHref={EXPIRING_FILES_PATH}
        profileBase="/dashboard/admin/human-resources/employees"
      />
    </div>
  )
}
