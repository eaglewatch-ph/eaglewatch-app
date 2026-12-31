// app/dashboard/admin/human-resources/applicants/page.tsx
//
// HR's Applicants page: today's line, another day, everyone still open. The layout above gates the section too; the page
// states its own gate.
import { canEditSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { loadDay, loadDayCounts, type DayCounts, type DayRow } from '@/lib/applicants/load'
import { requireAdmin } from '@/lib/auth'
import { addDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { createClient } from '@/lib/supabase/server'
import { unstable_rethrow } from 'next/navigation'
import { readLineVersion } from './actions'
import ApplicantsDesk from './ApplicantsDesk'

export const metadata = { title: 'Applicants' }
export const dynamic = 'force-dynamic'

/** A real calendar day, not after today. */
function isPastOrToday(date: string | undefined, today: string): date is string {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T12:00:00Z`))) return false
  return addDaysPHT(date, 0) === date && date <= today
}

export default async function ApplicantsPage({ searchParams }: { searchParams: Promise<{ view?: string; date?: string }> }) {
  await requireAdmin()
  await requireAdminSection('human-resources')
  const canEdit = canEditSection(await getAdminAccess(), 'human-resources')

  const params = await searchParams
  const view = params.view === 'date' || params.view === 'open' ? params.view : 'today'
  const today = getRequestTodayPHT()
  const date = view !== 'date' ? today : isPastOrToday(params.date, today) ? params.date : addDaysPHT(today, -1)

  let rows: DayRow[] = []
  let counts: DayCounts | null = null
  let failed = false
  let version: string | null = null
  // All open reads by action from the page, so its search text never reaches an address.
  if (view !== 'open') {
    // The version is read BEFORE the rows: a change in between is then seen by the next check.
    if (view === 'today') {
      const line = await readLineVersion()
      version = 'ok' in line ? line.data.version : null
    }
    try {
      const supabase = await createClient()
      rows = await loadDay(supabase, date, today)
      if (view === 'date') counts = await loadDayCounts(supabase, date)
    } catch (error) {
      unstable_rethrow(error)
      console.error('[applicants] page read failed', { kind: view, error })
      failed = true
    }
  }

  return (
    <ApplicantsDesk
      view={view}
      today={today}
      date={date}
      rows={rows}
      counts={counts}
      failed={failed}
      version={version}
      canEdit={canEdit}
    />
  )
}
