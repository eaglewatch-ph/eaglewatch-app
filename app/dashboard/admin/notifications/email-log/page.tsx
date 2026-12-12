import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { getAdminContext } from '@/lib/auth'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import SettingsSectionTabs from '../../settings/SettingsSectionTabs'
import EmailLogFilters from './EmailLogFilters'
import EmailLogTableClient, { type EmailLogRow } from './EmailLogTableClient'
import { resolveEmailLogLabel, resolveEmailLogResourceHref, isTestSend } from '@/lib/notifications/email-log-display'
import { getDeliveryForMessages, summarizeDelivery } from '@/lib/notifications/delivery-status'
import { TAP_MD } from '@/lib/ui/tap-target'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

export const metadata = { title: 'Email Log' }


export const dynamic = 'force-dynamic'
const PAGE_SIZE = 50

export default async function EmailLogPage({ searchParams }: {
  searchParams: Promise<{ status?: string; source?: string; kind?: string; reason?: string; recipient?: string; from?: string; to?: string; page?: string }>
}) {
  let ctx
  try { ctx = await getAdminContext() } catch { notFound() }
  const access = await getAdminAccess()
  if (!(ctx.isSuperAdmin || access?.isDepartmentManager)) notFound()

  if (!hasAdminClient()) {
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-5')}>
        <SettingsSectionTabs isSuperAdmin={ctx.isSuperAdmin} isDepartmentManager={!!access?.isDepartmentManager} />
        <div className="bg-amber-50 border border-amber-200 text-amber-900 rounded-lg px-4 py-3 text-sm">
          The email log is unavailable — <code className="font-mono">SUPABASE_SERVICE_ROLE_KEY</code> is not configured for this environment.
        </div>
      </div>
    )
  }

  const params = await searchParams
  const status    = params.status?.trim()    || ''
  const source    = params.source?.trim()     || ''
  const kind      = params.kind?.trim()       || ''
  // Comma-separated so the Settings "held in 24h" badge can link to exactly
  // what it counts (throttled,fanout_cap,daily_reserve) without matching paused/no_address.
  const reason    = params.reason?.trim()     || ''
  const reasons   = reason ? reason.split(',').map((r) => r.trim()).filter(Boolean) : []
  const recipient = params.recipient?.trim()  || ''
  const from      = params.from               || ''
  const to        = params.to                 || ''
  const page      = Math.max(1, parseInt(params.page ?? '1', 10) || 1)
  const offset    = (page - 1) * PAGE_SIZE

  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let query = (admin as any)
    .from('email_send_log')
    .select('*', { count: 'exact' })
    .order('created_at', { ascending: false })

  if (status)    query = query.eq('status', status)
  if (source)    query = query.eq('source', source)
  if (kind)      query = query.eq('kind', kind)
  if (reasons.length > 0) query = query.in('reason', reasons)
  if (recipient) query = query.ilike('to_email', `%${recipient}%`)
  if (from)      query = query.gte('created_at', phtDayBoundsUtc(from).gteUtc)
  if (to)        query = query.lte('created_at', phtDayBoundsUtc(to).lteUtc)
  query = query.range(offset, offset + PAGE_SIZE - 1)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const adminAny = admin as any
  const [{ data: regRows }, { data: rowsRaw, count }, { data: kindRows }] = await Promise.all([
    adminAny.from('notification_registry').select('source, key, label'),
    query,
    adminAny.from('email_send_log').select('source, kind').not('kind', 'is', null).limit(5000),
  ])

  // Registry label map (built first — both the row mapping and the kind dropdown use it).
  const labelBy = new Map<string, string>()
  for (const r of (regRows ?? []) as { source: string; key: string; label: string }[]) labelBy.set(`${r.source}:${r.key}`, r.label)

  // Webhook delivery events for just this page's 50 rows (chunked internally).
  // Sequential on purpose: it needs the message ids the rows query returns.
  const deliveryByMessage = await getDeliveryForMessages(
    ((rowsRaw ?? []) as Record<string, unknown>[])
      .map((r) => (r.provider_message_id as string | null) ?? '')
      .filter(Boolean),
  )

  const rows: EmailLogRow[] = ((rowsRaw ?? []) as Record<string, unknown>[]).map((r) => {
    const src = (r.source as string | null) ?? null
    const knd = (r.kind as string | null) ?? null
    const resourceType = (r.resource_type as string | null) ?? null
    const resourceId = (r.resource_id as string | null) ?? null
    const registryLabel = knd ? (labelBy.get(`${src ?? ''}:${knd}`) ?? null) : null
    const kindLabel = resolveEmailLogLabel({ source: src, kind: knd, registryLabel })
    const messageId = (r.provider_message_id as string | null) ?? null
    return {
      id: String(r.id ?? ''),
      created_at: String(r.created_at ?? ''),
      fmtTime: formatPhtDateTime(String(r.created_at ?? ''), 'medium'),
      to_email: String(r.to_email ?? ''),
      cc_count: Number(r.cc_count ?? 0),
      bcc_count: Number(r.bcc_count ?? 0),
      subject: (r.subject as string | null) ?? null,
      source: src, kind: knd, kindLabel,
      status: String(r.status ?? ''),
      reason: (r.reason as string | null) ?? null,
      error: (r.error as string | null) ?? null,
      href: resolveEmailLogResourceHref(resourceType, resourceId),
      isTest: isTestSend(src, knd),
      delivery: messageId ? summarizeDelivery(deliveryByMessage.get(messageId)) : null,
    }
  })
  const total = count ?? 0
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))

  // Distinct kinds present in the log, for the filter dropdown (label-resolved).
  const kindSet = new Map<string, string>()
  for (const r of (kindRows ?? []) as { source: string | null; kind: string | null }[]) {
    if (!r.kind) continue
    kindSet.set(r.kind, resolveEmailLogLabel({ source: r.source, kind: r.kind, registryLabel: labelBy.get(`${r.source ?? ''}:${r.kind}`) ?? null }))
  }
  const kindOptions = [...kindSet.entries()].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label))

  function pageHref(p: number): string {
    const s = new URLSearchParams()
    if (status)    s.set('status', status)
    if (source)    s.set('source', source)
    if (kind)      s.set('kind', kind)
    if (reason)    s.set('reason', reason)
    if (recipient) s.set('recipient', recipient)
    if (from)      s.set('from', from)
    if (to)        s.set('to', to)
    if (p > 1)     s.set('page', String(p))
    const qs = s.toString()
    return `/dashboard/admin/notifications/email-log${qs ? `?${qs}` : ''}`
  }

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-5')}>
      <div>
        <SettingsSectionTabs isSuperAdmin={ctx.isSuperAdmin} isDepartmentManager={!!access?.isDepartmentManager} />
        <p className="text-sm text-gray-500 mt-1">
          Every automated email the app has attempted to send — recipient, type, and delivery status. Read-only.
        </p>
      </div>

      <EmailLogFilters kinds={kindOptions} />
      <EmailLogTableClient rows={rows} />

      <div className="flex items-center justify-between text-xs text-gray-500">
        <span>{total === 0 ? '0 rows' : `${offset + 1}–${Math.min(offset + PAGE_SIZE, total)} of ${total.toLocaleString()}`}</span>
        <div className="flex items-center gap-2">
          <Link href={pageHref(Math.max(1, page - 1))} aria-disabled={page <= 1}
            className={cn(TAP_MD, `inline-flex items-center px-2 py-1 border border-gray-300 rounded-md hover:bg-gray-50 ${page <= 1 ? 'pointer-events-none opacity-40' : ''}`)}>‹ Prev</Link>
          <span className="tabular-nums">Page {page} of {totalPages}</span>
          <Link href={pageHref(Math.min(totalPages, page + 1))} aria-disabled={page >= totalPages}
            className={cn(TAP_MD, `inline-flex items-center px-2 py-1 border border-gray-300 rounded-md hover:bg-gray-50 ${page >= totalPages ? 'pointer-events-none opacity-40' : ''}`)}>Next ›</Link>
        </div>
      </div>
    </div>
  )
}
