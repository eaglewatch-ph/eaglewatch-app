// CSV of the sub-reason capture worklist — both buckets (recordable +
// no-movement-on-file), flagged by the "Movement on file" column so the
// offline copy carries the same honesty as the page.
import { redirect } from 'next/navigation'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createAdminClient } from '@/lib/supabase/admin'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { exitReasonLabel } from '@/lib/experience/constants'
import type { SubReasonWorklistRow } from '@/lib/experience/subreason-worklist'
import { loadSubReasonWorklist } from '../data'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const COLUMNS: CsvColumn<SubReasonWorklistRow>[] = [
  { header: 'Name', accessor: r => r.name },
  { header: 'Guard code', accessor: r => r.code ?? '' },
  { header: 'Exit date', accessor: r => r.exitDate },
  { header: 'Days since exit', accessor: r => String(r.daysSinceExit) },
  { header: 'Reason', accessor: r => exitReasonLabel(r.reason) },
  { header: 'Last detachment', accessor: r => r.detachment },
  { header: 'Movement on file', accessor: r => (r.movementId ? 'Yes' : 'No') },
]

export async function GET() {
  // Route handlers skip the HR layout gate — enforce it here, same as the
  // main experience export route.
  const access = await requireAdminSection('human-resources')
  // requireAdminSection also admits a profile with admin_classifications but no admin role; the service-role read below needs the admin tier.
  if (!access.isAdmin) redirect('/dashboard')
  const admin = createAdminClient()
  const d = await loadSubReasonWorklist(admin)
  return csvResponse(
    `experience-subreason-worklist-${d.today}.csv`,
    toCsv(COLUMNS, [...d.recordable, ...d.unlinked]),
  )
}
