import type { NextRequest } from 'next/server'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { deriveSource } from '@/lib/website-leads/types'
import { agingLabel } from '@/lib/website-leads/aging'
import {
  tokenizeLeadSearch,
  applyLeadSearch,
  INQUIRY_SEARCH_COLUMNS,
  APPLICATION_SEARCH_COLUMNS,
} from '@/lib/website-leads/search'
import { fetchKeysetRows } from '@/lib/dashboard/fetch-keyset-rows'
import { todayPHT } from '@/lib/datetime/pht'

export const dynamic = 'force-dynamic'

const MAX_ROWS = 5000

export async function GET(req: NextRequest) {
  // A route handler gets no layout gate, so the website-leads section VIEW gate the page sits
  // behind (layout.tsx) is repeated here, like survey-ics and proposal-pdf. requireAdminSection
  // is also the admin-role gate (canViewSection denies every non-admin) and returns the snapshot.
  const access = await requireAdminSection('website-leads')
  const sp = req.nextUrl.searchParams
  const tab = sp.get('tab') === 'applications' ? 'applications' : 'inquiries'
  const table = tab === 'inquiries' ? 'website_inquiries' : 'website_applications'
  const supabase = await createClient()

  const cols = tab === 'inquiries'
    ? 'id, created_at, status, company, contact_person, email, phone, num_guards, site_details, lang, meta'
    : 'id, created_at, status, full_name, mobile, position, license_no, experience, lang, meta'

  // ExportCsvButton forwards the page's current filters, so a filtered view must
  // export the filtered rows — otherwise "Export" silently hands back all 5,000
  // leads while the screen shows three.
  const searchTokens = tokenizeLeadSearch(sp.get('q'))
  const searchColumns = tab === 'inquiries' ? INQUIRY_SEARCH_COLUMNS : APPLICATION_SEARCH_COLUMNS

  // The API answers at most 1,000 rows per request, so a plain .limit(MAX_ROWS) silently stopped at 1,000 leads. fetchKeysetRows pages the
  // (created_at desc, id asc) order by keyset (the id tiebreak runs ascending, as it always did here): leads arrive live, and an OFFSET page would repeat a lead
  // that lands at the top mid-export.
  let read
  try {
    read = await fetchKeysetRows<any>(
      () => {
        let query = (supabase as any).from(table).select(cols)

        // "My leads ✓" was already forwarded in the query string but never applied —
        // the same silent-unfiltered-export bug as `q`, so it gets fixed alongside.
        if (sp.get('mine') === '1' && access?.userId) {
          query = query.eq('assigned_to', access.userId)
        }

        return applyLeadSearch(query, searchTokens, searchColumns)
      },
      { sort: { column: 'created_at', ascending: false }, tiebreakAscending: true, maxRows: MAX_ROWS },
    )
  } catch (e) {
    return new Response(`Export failed: ${e instanceof Error ? e.message : 'read failed'}`, { status: 500 })
  }
  const { rows: data, truncated } = read

  const nowMs = Date.now()
  const rows = data.map((r: any) => ({ ...r, source: deriveSource(r.meta ?? null) }))

  const INQUIRY_COLS: CsvColumn<any>[] = [
    { header: 'Received', accessor: (r) => r.created_at },
    { header: 'Aging', accessor: (r) => agingLabel(r.created_at, nowMs) },
    { header: 'Status', accessor: (r) => r.status },
    { header: 'Company', accessor: (r) => r.company },
    { header: 'Contact', accessor: (r) => r.contact_person },
    { header: 'Email', accessor: (r) => r.email ?? '' },
    { header: 'Phone', accessor: (r) => r.phone ?? '' },
    { header: 'Guards', accessor: (r) => r.num_guards ?? '' },
    { header: 'Site Details', accessor: (r) => r.site_details ?? '' },
    { header: 'Lang', accessor: (r) => r.lang },
    { header: 'Source', accessor: (r) => r.source ?? '' },
  ]
  const APPLICATION_COLS: CsvColumn<any>[] = [
    { header: 'Received', accessor: (r) => r.created_at },
    { header: 'Aging', accessor: (r) => agingLabel(r.created_at, nowMs) },
    { header: 'Status', accessor: (r) => r.status },
    { header: 'Applicant', accessor: (r) => r.full_name },
    { header: 'Mobile', accessor: (r) => r.mobile },
    { header: 'Position', accessor: (r) => r.position },
    { header: 'License', accessor: (r) => r.license_no ?? '' },
    { header: 'Experience', accessor: (r) => r.experience ?? '' },
    { header: 'Lang', accessor: (r) => r.lang },
    { header: 'Source', accessor: (r) => r.source ?? '' },
  ]

  const csv = toCsv(tab === 'inquiries' ? INQUIRY_COLS : APPLICATION_COLS, rows)
  const notice = truncated ? `# Export limited to first ${MAX_ROWS} rows — only the ${MAX_ROWS} newest leads matching the filters were read; older ones are not in this file.\r\n` : ''
  const today = todayPHT()
  return csvResponse(`website-${tab}-${today}.csv`, notice + csv)
}
