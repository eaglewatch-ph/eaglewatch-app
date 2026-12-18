// app/dashboard/admin/notifications/email-log/export/route.ts
// CSV export for the Email Activity Log. Honors the same query params as the
// page (status, kind, recipient, from, to). Capped at 5,000 rows.
import { NextRequest } from 'next/server'
import { getAdminContext } from '@/lib/auth'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { fetchKeysetRows } from '@/lib/dashboard/fetch-keyset-rows'
import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { resolveEmailLogLabel, resolveEmailLogResourceHref } from '@/lib/notifications/email-log-display'
import { getDeliveryForMessages, summarizeDelivery } from '@/lib/notifications/delivery-status'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

export const dynamic = 'force-dynamic'
const MAX_ROWS = 5000

type ExportRow = {
  time: string; status: string; reason: string; to_email: string
  source: string; type_label: string; link: string
  subject: string; error: string; provider_message_id: string; delivery: string
  resource_type: string; resource_id: string
}

const COLUMNS: CsvColumn<ExportRow>[] = [
  { header: 'Time (PHT)',  accessor: (r) => r.time },
  { header: 'Status',      accessor: (r) => r.status },
  { header: 'Reason',      accessor: (r) => r.reason },
  { header: 'Recipient',   accessor: (r) => r.to_email },
  { header: 'Source',      accessor: (r) => r.source },
  { header: 'Type',        accessor: (r) => r.type_label },
  { header: 'Link',        accessor: (r) => r.link },
  { header: 'Subject',     accessor: (r) => r.subject },
  { header: 'Error',       accessor: (r) => r.error },
  { header: 'Delivery',    accessor: (r) => r.delivery },
  { header: 'Resource Type', accessor: (r) => r.resource_type },
  { header: 'Resource ID', accessor: (r) => r.resource_id },
  { header: 'Provider Msg ID', accessor: (r) => r.provider_message_id },
]

export async function GET(req: NextRequest) {
  let ctx
  try { ctx = await getAdminContext() } catch (e) {
    if (e instanceof Error && (e as { digest?: string }).digest?.startsWith('NEXT_REDIRECT')) throw e
    return new Response('Forbidden', { status: 403 })
  }
  const access = await getAdminAccess()
  if (!(ctx.isSuperAdmin || access?.isDepartmentManager)) return new Response('Forbidden', { status: 403 })
  if (!hasAdminClient()) return new Response('Service role key not configured', { status: 503 })

  const sp = req.nextUrl.searchParams
  const status    = sp.get('status')?.trim()    ?? ''
  const source    = sp.get('source')?.trim()     ?? ''
  const kind      = sp.get('kind')?.trim()       ?? ''
  const recipient = sp.get('recipient')?.trim()  ?? ''
  const from      = sp.get('from')               ?? ''
  const to        = sp.get('to')                 ?? ''

  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const adminAny = admin as any
  // The API answers at most 1,000 rows per request, so a plain .limit(MAX_ROWS + 1) silently stopped at 1,000 sends and the truncation note below could
  // never fire. fetchKeysetRows pages the (created_at desc, id desc) order by keyset: the log grows live, and an OFFSET page would repeat a send that
  // lands at the top mid-export.
  const buildQuery = () => {
    let query = adminAny
      .from('email_send_log')
      .select('id, created_at, status, reason, to_email, source, kind, subject, error, provider_message_id, resource_type, resource_id')
    if (status)    query = query.eq('status', status)
    if (source)    query = query.eq('source', source)
    if (kind)      query = query.eq('kind', kind)
    if (recipient) query = query.ilike('to_email', `%${recipient}%`)
    if (from)      query = query.gte('created_at', phtDayBoundsUtc(from).gteUtc)
    if (to)        query = query.lte('created_at', phtDayBoundsUtc(to).lteUtc)
    return query
  }

  // Registry labels + the rows in parallel (mirrors the page's Promise.all).
  let read, regRows
  try {
    ;[{ data: regRows }, read] = await Promise.all([
      adminAny.from('notification_registry').select('source, key, label'),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fetchKeysetRows<Record<string, any>>(buildQuery, { sort: { column: 'created_at', ascending: false }, maxRows: MAX_ROWS }),
    ])
  } catch (e) {
    return new Response(`Export failed: ${e instanceof Error ? e.message : 'read failed'}`, { status: 500 })
  }
  const labelBy = new Map<string, string>()
  for (const r of (regRows ?? []) as { source: string; key: string; label: string }[]) labelBy.set(`${r.source}:${r.key}`, r.label)

  // fetchKeysetRows has already dropped the probe row, so the delivery lookup (one round trip per 100 message ids) covers only exported rows.
  const { rows: exportRaw, truncated } = read
  // strict: a failed lookup must not download as a CSV whose Delivery column is blank on every row (the page keeps its quiet empty-state fallback).
  let deliveryByMessage
  try {
    deliveryByMessage = await getDeliveryForMessages(
      exportRaw.map((r) => (r.provider_message_id as string | null) ?? '').filter(Boolean),
      { strict: true },
    )
  } catch {
    return new Response('Export failed: delivery status could not be read. Try again.', { status: 500 })
  }

  const origin = req.nextUrl.origin
  const finalRows: ExportRow[] = exportRaw.map((r) => {
    const src = (r.source as string | null) ?? null
    const knd = (r.kind as string | null) ?? null
    const rt = (r.resource_type as string | null) ?? null
    const rid = (r.resource_id as string | null) ?? null
    const href = resolveEmailLogResourceHref(rt, rid)
    const messageId = (r.provider_message_id as string | null) ?? null
    return {
      time: r.created_at
        ? formatPhtDateTime(new Date(r.created_at as string), 'medium')
        : '',
      status:  String(r.status ?? ''),
      reason:  String(r.reason ?? ''),
      to_email: String(r.to_email ?? ''),
      source:  src ?? '',
      type_label: resolveEmailLogLabel({ source: src, kind: knd, registryLabel: knd ? (labelBy.get(`${src ?? ''}:${knd}`) ?? null) : null }),
      link: href ? `${origin}${href}` : '',
      subject: String(r.subject ?? ''),
      error:   String(r.error ?? ''),
      provider_message_id: String(r.provider_message_id ?? ''),
      delivery: (messageId ? summarizeDelivery(deliveryByMessage.get(messageId))?.text : '') ?? '',
      resource_type: rt ?? '',
      resource_id: rid ?? '',
    }
  })

  const csv = toCsv(COLUMNS, finalRows)
  const notice = truncated ? `# Export limited to first ${MAX_ROWS} rows — refine your date/filter to export a narrower window.\r\n` : ''
  return csvResponse('email-activity-log.csv', notice + csv)
}
