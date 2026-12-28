// app/dashboard/admin/human-resources/supervisors/export-promotions/route.ts
//
// CSV export for the Promotions history tab. Honors the same query params
// as the tab (dir = promote|demote|lateral). Capped at 5,000 rows.
// Resolves changed_by UUIDs → emails via a single profiles lookup.

import { NextRequest } from 'next/server'
import { parseDirectionFilter, reclassifyDirectionShortLabel } from '@/lib/employees/reclassify-pure'
import { requireAdminExportAccess } from '@/lib/export-auth'
import { createClient } from '@/lib/supabase/server'
import { phtDayBoundsUtc, todayPHT } from '@/lib/datetime/pht'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { fetchKeysetRows } from '@/lib/dashboard/fetch-keyset-rows'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

export const dynamic = 'force-dynamic'

const MAX_ROWS = 5000

type ExportRow = {
  date: string
  person: string
  guard_code: string
  direction: string
  from_type: string
  to_type: string
  detachment: string
  reason: string
  changed_by: string
}

const COLUMNS: CsvColumn<ExportRow>[] = [
  { header: 'Date (PHT)',   accessor: (r) => r.date },
  { header: 'Person',       accessor: (r) => r.person },
  { header: 'Guard Code',   accessor: (r) => r.guard_code },
  { header: 'Direction',    accessor: (r) => r.direction },
  { header: 'From',         accessor: (r) => r.from_type },
  { header: 'To',           accessor: (r) => r.to_type },
  { header: 'Detachment',   accessor: (r) => r.detachment },
  { header: 'Reason',       accessor: (r) => r.reason },
  { header: 'Changed by',   accessor: (r) => r.changed_by },
]

export async function GET(req: NextRequest) {
  // A route handler skips the section layout gate, so check the HR section here, before any data load.
  const denied = await requireAdminExportAccess('human-resources')
  if (denied) return denied

  const sp   = req.nextUrl.searchParams
  const dir  = sp.get('dir') ?? ''
  const from = sp.get('from') ?? ''
  const to   = sp.get('to') ?? ''
  const qStr = sp.get('q') ?? ''

  const supabase = await createClient()

  // Search across person name / guard code / detachment name. The id lookups run once; the page queries below reuse their result.
  const search = qStr.trim()
  let searchOr: string | null = null
  let searchMatchesNothing = false
  if (search) {
    const like = `%${search}%`
    const [{ data: emps, error: empsError, status: empsStatus }, { data: dets, error: detsError, status: detsStatus }] = await Promise.all([
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('employees').select('id').ilike('full_name', like).limit(100),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('detachments').select('id').ilike('name', like).limit(100),
    ])
    // A failed lookup must not look like "no match" and download an empty CSV.
    if (empsError || detsError || empsStatus === 0 || detsStatus === 0) return new Response('Export failed: could not search the promotions history', { status: 500 })
    const empIds = ((emps ?? []) as { id: string }[]).map((e) => e.id)
    const detIds = ((dets ?? []) as { id: string }[]).map((d) => d.id)
    // Inside .or() the ilike wildcard is `*` (not `%`) and reserved chars
    // ( ) , " break the grammar — gate guard_code on code-like input; names
    // match via empIds from the .ilike above.
    const ors: string[] = []
    if (/^[A-Za-z0-9 ._-]+$/.test(search)) ors.push(`guard_code.ilike.*${search}*`)
    if (empIds.length) ors.push(`employee_id.in.(${empIds.join(',')})`) // csv-ok: PostgREST in.(…) filter list, not a CSV row
    if (detIds.length) ors.push(`detachment_id.in.(${detIds.join(',')})`) // csv-ok: PostgREST in.(…) filter list, not a CSV row
    if (ors.length) searchOr = ors.join(',') // csv-ok: PostgREST .or() filter list, not a CSV row
    else searchMatchesNothing = true
  }

  // The API answers at most 1,000 rows per request, so a plain .limit(MAX_ROWS + 1) silently stopped at 1,000 changes and the truncation note below could
  // never fire. fetchKeysetRows pages the (changed_at desc, id desc) order by keyset; repeated .or() calls AND in PostgREST, so the search group and the cursor combine.
  let read
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    read = await fetchKeysetRows<Record<string, any>>(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let query = (supabase as any)
        .from('employee_classification_changes')
        .select('id, employee_id, guard_code, from_type, to_type, direction, reason, changed_at, changed_by, employees!employee_id(full_name), detachments!detachment_id(name)')

      const dirFilter = parseDirectionFilter(dir)
      if (dirFilter) query = query.eq('direction', dirFilter)
      // Date range — PHT-day bounds (CLAUDE.md invariant #5: phtDayBoundsUtc).
      if (from) query = query.gte('changed_at', phtDayBoundsUtc(from).gteUtc)
      if (to)   query = query.lte('changed_at', phtDayBoundsUtc(to).lteUtc)
      if (searchOr) query = query.or(searchOr)
      if (searchMatchesNothing) query = query.eq('id', '00000000-0000-0000-0000-000000000000')
      return query
    }, { sort: { column: 'changed_at', ascending: false }, maxRows: MAX_ROWS })
  } catch (e) {
    console.error('[export-promotions] could not read the promotions history', { error: e })
    return new Response('Export failed: could not read the promotions history', { status: 500 })
  }

  type RawRow = {
    id: string
    employee_id: string
    guard_code: string | null
    from_type: string
    to_type: string
    direction: string
    reason: string | null
    changed_at: string
    changed_by: string | null
    employees: { full_name?: string | null } | null
    detachments: { name?: string | null } | null
  }

  const { rows: pageRowsRead, truncated } = read
  const pageRows = pageRowsRead as RawRow[]

  // Resolve changed_by UUIDs → emails, chunked (up to 5,000 changes can name more people than one .in() carries); a lost lookup fails the export.
  const changedByIds = Array.from(
    new Set(pageRows.map((r) => r.changed_by).filter((v): v is string => !!v))
  )
  const emailById = new Map<string, string>()
  try {
    const profiles = await selectInChunksStrict<{ id: string; email: string | null }>(
      changedByIds,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (chunk) => (supabase as any).from('profiles').select('id, email').in('id', chunk),
    )
    for (const p of profiles) if (p.email) emailById.set(p.id, p.email)
  } catch (e) {
    console.error('[export-promotions] could not read who made the changes', { error: e })
    return new Response('Export failed: could not read who made the changes', { status: 500 })
  }

  const rows: ExportRow[] = pageRows.map((r) => ({
    date: formatPhtDateTime(new Date(r.changed_at), 'medium'),
    person:     r.employees?.full_name ?? '',
    guard_code: r.guard_code ?? '',
    direction:  reclassifyDirectionShortLabel(r.direction),
    from_type:  r.from_type,
    to_type:    r.to_type,
    detachment: r.detachments?.name ?? '',
    reason:     r.reason ?? '',
    changed_by: r.changed_by ? (emailById.get(r.changed_by) ?? '') : '',
  }))

  const today = todayPHT()
  const csv = toCsv(COLUMNS, rows)
  const notice = truncated
    ? `# Export limited to first ${MAX_ROWS} rows — use the direction filter to narrow the window.\r\n`
    : ''

  return csvResponse(`reclassifications-${today}.csv`, notice + csv)
}
