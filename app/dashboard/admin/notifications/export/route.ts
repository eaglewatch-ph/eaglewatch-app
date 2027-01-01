// app/dashboard/admin/notifications/export/route.ts
//
// CSV export of admin notifications, honoring the same filters as the inbox
// page. Returns all matching rows (up to 5000) as a downloadable CSV.
// This is a route handler, NOT a server-action file — it is NOT subject to the
// rate-limit ratchet (no ALLOWLIST entry needed).

import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { profileName } from '@/lib/profiles/profile-names'
import { fetchKeysetRows } from '@/lib/dashboard/fetch-keyset-rows'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { todayPHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

export const dynamic = 'force-dynamic'

const MAX_ROWS = 5000

function applyFilters(
  query: any,
  sp: URLSearchParams,
) {
  const tab = sp.get('tab') ?? 'all'
  if (tab === 'action') {
    query = query.eq('action_required', true).eq('status', 'unread').eq('archived', false)
  } else if (tab === 'archived') {
    query = query.eq('archived', true)
  } else {
    query = query.eq('archived', false)
  }

  const read = sp.get('read')
  const severity = sp.get('severity')
  const topic = sp.get('topic')
  const detachment = sp.get('detachment')
  const q = sp.get('q')?.trim()

  if (read) query = query.eq('read_by_me', read === 'read')
  if (severity) query = query.eq('severity', severity)
  if (topic) query = query.eq('topic', topic)
  if (detachment) query = query.eq('detachment_id', detachment)
  if (q) {
    const safe = q.replace(/[%_]/g, (m) => `\\${m}`)
    query = query.or(`title.ilike.%${safe}%,body.ilike.%${safe}%`)
  }

  return query
}

type ExportRow = {
  created: string
  severity: string
  topic: string
  label: string
  title: string
  body: string
  detachment: string
  status: string
  acknowledged_by: string
  acknowledged_at: string
}

const COLUMNS: CsvColumn<ExportRow>[] = [
  { header: 'Created (PHT)',     accessor: (r) => r.created },
  { header: 'Severity',          accessor: (r) => r.severity },
  { header: 'Topic',             accessor: (r) => r.topic },
  { header: 'Label',             accessor: (r) => r.label },
  { header: 'Title',             accessor: (r) => r.title },
  { header: 'Body',              accessor: (r) => r.body },
  { header: 'Detachment',        accessor: (r) => r.detachment },
  { header: 'Status',            accessor: (r) => r.status },
  { header: 'Acknowledged by',   accessor: (r) => r.acknowledged_by },
  { header: 'Acknowledged at (PHT)', accessor: (r) => r.acknowledged_at },
]

export async function GET(request: Request) {
  await requireAdmin()

  const sp = new URL(request.url).searchParams
  const supabase = await createClient()

  const selectCols = 'id, type, label, topic, severity, title, body, payload, created_at, detachment_id, resource_type, resource_id, status, action_required, read_by_me, archived, acknowledged_at, acknowledged_by'

  // The API answers at most 1,000 rows per request, so a plain .limit(MAX_ROWS) silently stopped at 1,000 notifications. fetchKeysetRows pages the
  // (created_at desc, id desc) order by keyset: the inbox grows live, and an OFFSET page would repeat a notification that lands at the top mid-export.
  let read
  try {
    read = await fetchKeysetRows<any>(
      () => applyFilters((supabase as any).from('v_admin_inbox').select(selectCols), sp),
      { sort: { column: 'created_at', ascending: false }, maxRows: MAX_ROWS },
    )
  } catch (e) {
    return new Response(`Export failed: ${e instanceof Error ? e.message : 'read failed'}`, { status: 500 })
  }
  const { rows: rawRows, truncated } = read

  // Up to 5,000 rows can name more acknowledgers/detachments than one .in() carries (URL length, the 1,000-row response cap): chunk both lookups and
  // fail the export rather than print blank names for ids whose lookup was lost. The detachment names come from this one strict lookup (the page's
  // enrichInboxRows only back-fills facts.detachmentName from the same table, which the row mapping below already falls back to).
  const ackIds = [...new Set(
    rawRows
      .map((r: any) => r.acknowledged_by)
      .filter((id: any): id is string => typeof id === 'string')
  )] as string[]
  const detIds = [...new Set(
    rawRows
      .map((r: any) => r.detachment_id)
      .filter((id: any): id is string => typeof id === 'string')
  )] as string[]
  const profileMap: Record<string, string> = {}
  const detNames: Record<string, string> = {}
  try {
    const [profiles, dets] = await Promise.all([
      selectInChunksStrict<{ id: string; full_name: string | null; first_name: string | null; last_name: string | null }>(
        ackIds,
        (chunk) => (supabase as any).from('profiles').select('id, full_name, first_name, last_name').in('id', chunk),
      ),
      selectInChunksStrict<{ id: string; name: string | null }>(
        detIds,
        (chunk) => (supabase as any).from('detachments').select('id, name').in('id', chunk),
      ),
    ])
    for (const p of profiles) profileMap[p.id] = profileName(p) ?? ''
    for (const d of dets) if (d.name) detNames[d.id] = d.name
  } catch (e) {
    return new Response(`Export failed: ${e instanceof Error ? e.message : 'read failed'}`, { status: 500 })
  }

  const rows: ExportRow[] = rawRows.map((r: any) => {
    const detName =
      r.payload?.facts?.detachmentName ??
      (r.detachment_id ? (detNames[r.detachment_id] ?? '') : '')

    return {
      created: formatPhtDateTime(r.created_at, 'monthDay', { fallback: '' }),
      severity: r.severity ?? '',
      topic: r.topic ?? '',
      label: r.label ?? '',
      title: r.title ?? '',
      body: r.body ?? '',
      detachment: detName,
      status: r.status ?? '',
      acknowledged_by: r.acknowledged_by ? (profileMap[r.acknowledged_by] ?? '') : '',
      acknowledged_at: formatPhtDateTime(r.acknowledged_at, 'monthDay', { fallback: '' }),
    }
  })

  const csv = toCsv(COLUMNS, rows)
  const notice = truncated ? `# Export limited to first ${MAX_ROWS} rows — only the ${MAX_ROWS} most recent notifications matching the inbox filters were read; older ones are not in this file.\r\n` : ''
  const today = todayPHT()
  return csvResponse(`admin-notifications-${today}.csv`, notice + csv)
}
