// app/dashboard/admin/deployment/accessibility/submissions-export/route.ts
//
// CSV export for the Accessibility "All submissions" tab. Honors the same
// filters the page exposes (q/from/to/detachment/sagroup) plus an optional `type` narrowing to
// one section (changed/no_changes) — defaults to 'all'. Route handlers do NOT
// run the segment's layout, so this re-applies the deployment-section view
// gate itself (mirrors arrival-soundoffs/export/route.ts).

import { requireAdminSection } from '@/lib/admin-rbac/require'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { todayPHT, formatTimestampDatePHT } from '@/lib/datetime/pht'
import { createClient } from '@/lib/supabase/server'
import { loadSubmissionsForExport, type SubmissionRow } from '@/lib/accessibility/loader'
import { resolveSubmissionScope, normalizeCheckFilter } from '@/lib/accessibility/submission-filters'
import { loadChainSaGroups } from '@/lib/doc201/sa-grouping-server'
import { isUuid } from '@/lib/uuid'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const SUBMISSION_COLS: CsvColumn<SubmissionRow>[] = [
  { header: 'Submitted at', accessor: (r) => formatTimestampDatePHT(r.submittedAt) },
  { header: 'Employee', accessor: (r) => r.employeeName ?? '' },
  { header: 'Submitted via', accessor: (r) => r.submitterEmail ?? '' },
  { header: 'Guard code', accessor: (r) => r.guardCode ?? '' },
  { header: 'Status', accessor: (r) => r.status === 'changed' ? 'Confirmed changes' : 'No changes' },
  { header: 'Changed fields', accessor: (r) => r.changedFields.join('; ') },
  { header: 'Supervisor check', accessor: (r) => r.check?.label ?? '—' },
]

// authz-ok: requireAdminSection('deployment') gates the route. The plain export reads through the session client (RLS applies). With `?check=` (and for the
//   "Supervisor check" column) loadSubmissionsForExport reads with the service-role client, because the check tables are service-only: that read is
//   refused here unless the caller is an ACTIVE ADMIN (requireAdminSection lets a non-admin through when no classification restricts them), and the loader
//   asks for the same admin + Deployment-view gate again in front of the read itself.
export async function GET(request: Request) {
  const access = await requireAdminSection('deployment')
  const sp = new URL(request.url).searchParams
  const q = (sp.get('q') ?? '').trim()
  const from = sp.get('from') || null
  const to = sp.get('to') || null
  // Absent or unknown = no filter. A real value reads the service-only check table, so only an active admin may ask for it.
  const check = normalizeCheckFilter(sp.get('check'))
  if (check && !(access.isAdmin && access.isActive)) {
    return new Response('Only an admin can export by supervisor check.', { status: 403, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } })
  }
  const rawType = sp.get('type')
  const type: 'changed' | 'no_changes' | 'all' =
    rawType === 'changed' || rawType === 'no_changes' ? rawType : 'all'

  // The same scope the page resolves, so the CSV covers the guards on screen. The SA groups are only read when an SA group is asked for.
  const detachment = sp.get('detachment')
  const saGroup = sp.get('sagroup')
  const sa = saGroup && !isUuid(detachment) ? await loadChainSaGroups(await createClient()) : null
  // A failed read must not widen the download to every detachment: the page drops its chip, but a CSV has nothing to say so.
  if (sa?.error) return new Response('The SA group could not be read right now, so the export was not made. Try again.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } })
  const groups = sa?.groups ?? {}
  const { detachmentIds, overCap } = resolveSubmissionScope({ detachment, saGroup, groups })
  // An SA group was asked for but resolved to no restriction (it vanished, or it grew past the cap): refuse rather than export every detachment.
  if (saGroup && !isUuid(detachment) && detachmentIds === null) {
    const text = overCap
      ?'This SA group has too many stores to filter at once, so the export was not made. Pick one detachment instead.'
      : 'That SA group no longer exists. Pick the filter again.'
    return new Response(text, {
      status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
    })
  }

  let rows: SubmissionRow[]
  try {
    rows = await loadSubmissionsForExport({ q, fromDate: from, toDate: to, type, detachmentIds, check })
  } catch (e) {
    // A failed read must not become a short CSV that looks complete (anything else, e.g. the admin gate, keeps throwing).
    if (!(e instanceof Error) || e.name !== 'SubmissionsReadError') throw e
    return new Response('The submissions could not be read right now, so the export was not made. Try again.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } })
  }
  return csvResponse(`accessibility-submissions-${todayPHT()}.csv`, toCsv(SUBMISSION_COLS, rows))
}
