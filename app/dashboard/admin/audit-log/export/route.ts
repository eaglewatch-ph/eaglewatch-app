// app/dashboard/admin/audit-log/export/route.ts
//
// CSV export for the Audit Log. Honors the same query params as the page
// (q, resource, actor, from, to, hours). Capped at 5,000 rows — refine filters
// to export a smaller window. Each event's metadata is capped (see
// export-metadata.ts). Uses the admin client (service role) since the
// page is super-admin-only and needs to bypass RLS on audit_log.

import { NextRequest } from 'next/server'
import { getAdminContext } from '@/lib/auth'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { auditLogDateBounds, parseAuditLogHours } from '../date-filter'
import { fetchKeysetRows } from '@/lib/dashboard/fetch-keyset-rows'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { serializeExportMetadata } from '../export-metadata'

export const dynamic = 'force-dynamic'

const MAX_ROWS = 5000

type ExportRow = {
  time: string
  action: string
  actor_email: string
  actor_role: string
  resource_type: string
  resource_id: string
  ip: string
  user_agent: string
  metadata: string
}

const COLUMNS: CsvColumn<ExportRow>[] = [
  { header: 'Time (PHT)',      accessor: (r) => r.time },
  { header: 'Action',          accessor: (r) => r.action },
  { header: 'Actor Email',     accessor: (r) => r.actor_email },
  { header: 'Actor Role',      accessor: (r) => r.actor_role },
  { header: 'Resource Type',   accessor: (r) => r.resource_type },
  { header: 'Resource ID',     accessor: (r) => r.resource_id },
  { header: 'IP',              accessor: (r) => r.ip },
  { header: 'User Agent',      accessor: (r) => r.user_agent },
  { header: 'Metadata (JSON)', accessor: (r) => r.metadata },
]

export async function GET(req: NextRequest) {
  let ctx
  try {
    ctx = await getAdminContext()
  } catch (e) {
    if (e instanceof Error && (e as { digest?: string }).digest?.startsWith('NEXT_REDIRECT')) throw e
    return new Response('Forbidden', { status: 403 })
  }
  if (!ctx.isSuperAdmin) return new Response('Forbidden', { status: 403 })
  if (!hasAdminClient()) return new Response('Service role key not configured', { status: 503 })

  const sp = req.nextUrl.searchParams
  const q        = sp.get('q')?.trim()        ?? ''
  const resource = sp.get('resource')?.trim() ?? ''
  const actor    = sp.get('actor')            ?? ''
  const from     = sp.get('from')             ?? ''
  const to       = sp.get('to')               ?? ''
  const hours    = parseAuditLogHours(sp.get('hours'))

  const admin = createAdminClient()
  // The API answers at most 1,000 rows per request, so a plain .limit(MAX_ROWS + 1) silently stopped at 1,000 events and the truncation note below could
  // never fire. fetchKeysetRows pages the (created_at desc, id desc) order by keyset: the log grows live, and an OFFSET page would repeat an event that
  // lands at the top mid-export.
  let read
  try {
    // One window for every page: a rolling `hours` bound read from the clock per page would move its lower edge between pages and drop the oldest events.
    // Inside the try: a malformed from/to makes it throw, and that must answer with the route's own 500.
    const dateBounds = auditLogDateBounds(from, to, hours, Date.now())
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    read = await fetchKeysetRows<Record<string, any>>(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let query = (admin as any)
      .from('audit_log')
      .select('id, created_at, action, actor_email, actor_role, resource_type, resource_id, ip, user_agent, metadata')
    if (q)        query = query.like('action', `${q}%`)
    if (resource) {
      if (resource.includes(':')) {
        const [t, ...rest] = resource.split(':')
        const id = rest.join(':')
        if (t)  query = query.eq('resource_type', t)
        if (id) query = query.ilike('resource_id', `%${id}%`)
      } else {
        query = query.ilike('resource_id', `%${resource}%`)
      }
    }
    if (actor) query = query.eq('actor_id', actor)
    if (dateBounds.gte) query = query.gte('created_at', dateBounds.gte)
    if (dateBounds.lte) query = query.lte('created_at', dateBounds.lte)
      return query
    }, { sort: { column: 'created_at', ascending: false }, maxRows: MAX_ROWS })
  } catch (e) {
    return new Response(`Export failed: ${e instanceof Error ? e.message : 'read failed'}`, { status: 500 })
  }
  const { rows: data, truncated } = read

  const rows: ExportRow[] = (data as Record<string, unknown>[]).map((r) => ({
    time: r.created_at
      ? formatPhtDateTime(new Date(r.created_at as string), 'medium')
      : '',
    action:        String(r.action ?? ''),
    actor_email:   String(r.actor_email ?? ''),
    actor_role:    String(r.actor_role ?? ''),
    resource_type: String(r.resource_type ?? ''),
    resource_id:   String(r.resource_id ?? ''),
    ip:            String(r.ip ?? ''),
    user_agent:    String(r.user_agent ?? ''),
    metadata:      serializeExportMetadata(r.metadata),
  }))

  const csv = toCsv(COLUMNS, rows)
  const notice = truncated
    ? `# Export limited to first ${MAX_ROWS} rows — refine your date/filter to export a narrower window.\r\n`
    : ''

  return csvResponse('audit-log-export.csv', notice + csv)
}
