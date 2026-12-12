// app/dashboard/admin/deployment/accessibility/overdue-export/route.ts
//
// CSV export for the Accessibility "Overdue users" tab. Route handlers do NOT
// run the segment's layout, so this re-applies the deployment-section view
// gate itself (mirrors arrival-soundoffs/export/route.ts).

import { redirect } from 'next/navigation'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { todayPHT, formatTimestampDatePHT } from '@/lib/datetime/pht'
import { attachLastSignIns, loadOverdueRows, type OverdueRow } from '@/lib/accessibility/loader'
import { loadChaseGuards, filterChaseByDetachments, resolveChaseDetachment } from '@/lib/accessibility/chase-loader'
import { filterOverdueRowsToGuards, noAccountReasonText, splitOverdueForChase } from '@/lib/accessibility/chase'
import { filterOverdueRowsByQuery } from '@/lib/accessibility/overdue-search'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const OVERDUE_COLS: CsvColumn<OverdueRow>[] = [
  // One row per guard — a multi-account guard's sibling logins land in the
  // same cell so the export population matches the Overdue tab.
  { header: 'Email', accessor: (r) => r.accountEmails.join('; ') },
  { header: 'Guard name', accessor: (r) => r.guardName ?? '' },
  { header: 'Guard code', accessor: (r) => r.guardCode ?? '' },
  { header: 'Detachment', accessor: (r) => r.detachmentName ?? '' },
  { header: 'Last submitted', accessor: (r) => r.status === 'no_account' ? '' : r.lastSubmittedAt ? formatTimestampDatePHT(r.lastSubmittedAt) : 'Never' },
  // Sign-in is read for Never submitted rows only (blank elsewhere, and blank when it could not be read); last seen is the app's own heartbeat.
  { header: 'Last signed in', accessor: (r) => r.lastSignInAt ? formatTimestampDatePHT(r.lastSignInAt) : '' },
  { header: 'Last seen', accessor: (r) => r.lastSeenAt ? formatTimestampDatePHT(r.lastSeenAt) : '' },
  { header: 'Days overdue', accessor: (r) => r.status === 'no_account' ? noAccountReasonText(r.noAccountReason) : r.daysOverdue ?? 'Never filed' },
  // A failed reminder read is unknown, not "never reminded" (OverdueRow.reminderCheckFailed): the page says so, and so must the file.
  { header: 'Last reminded', accessor: (r) => r.lastNudgedAt ? formatTimestampDatePHT(r.lastNudgedAt) : r.reminderCheckFailed ? "Couldn't check" : '' },
]

export async function GET(request: Request) {
  const access = await requireAdminSection('deployment')
  // requireAdminSection also admits a profile with admin_classifications but no admin role; the service-role reads in the overdue loader need the admin tier.
  if (!access.isAdmin) redirect('/dashboard')
  // The same By guard rows as the page: split for the chase view, then narrowed to ?detachment= (the button forwards the query string).
  const [overdue, chase] = await Promise.all([loadOverdueRows(), loadChaseGuards()])
  const params = new URL(request.url).searchParams
  const active = await resolveChaseDetachment(params.get('detachment') ?? undefined, chase)
  const split = splitOverdueForChase(overdue, chase)
  const narrowed = active
    ? filterOverdueRowsToGuards(split, filterChaseByDetachments(chase, [active.key]).guards)
    : split
  // ...and by ?q= (name or guard code), trimmed like the page, so the file holds the matches the table shows.
  const rows = filterOverdueRowsByQuery(narrowed, (params.get('q') ?? '').trim())
  // The export keeps its full sign-in pass: every row of the file, not one page.
  return csvResponse(`accessibility-overdue-${todayPHT()}.csv`, toCsv(OVERDUE_COLS, await attachLastSignIns(rows)))
}
