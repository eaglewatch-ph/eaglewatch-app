import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { getAdminContext } from '@/lib/auth'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { auditLogDateBounds, parseAuditLogHours } from './date-filter'
import SettingsSectionTabs from '../settings/SettingsSectionTabs'
import AuditLogFilters from './AuditLogFilters'
import StoragePanel from './StoragePanel'
import AuditLogTableClient, { type AuditRow } from './AuditLogTableClient'
import { getRequestNow } from '@/lib/datetime/request-now'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

export const metadata = { title: 'Audit Log' }


export const dynamic = 'force-dynamic'

const PAGE_SIZE = 50

export default async function AuditLogPage({
  searchParams,
}: {
  searchParams: Promise<{
    q?: string
    resource?: string
    actor?: string
    from?: string
    to?: string
    hours?: string | string[]
    page?: string
  }>
}) {
  let ctx
  try {
    ctx = await getAdminContext()
  } catch {
    notFound()
  }
  if (!ctx.isSuperAdmin) notFound()

  const access = await getAdminAccess()

  if (!hasAdminClient()) {
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-5')}>
        <SettingsSectionTabs isSuperAdmin={ctx.isSuperAdmin} isDepartmentManager={!!access?.isDepartmentManager} />
        <div className="bg-amber-50 border border-amber-200 text-amber-900 rounded-lg px-4 py-3 text-sm">
          The audit log is unavailable — <code className="font-mono">SUPABASE_SERVICE_ROLE_KEY</code> is not configured for this environment.
        </div>
      </div>
    )
  }

  const params = await searchParams
  const q       = params.q?.trim()       || ''
  const resource = params.resource?.trim() || ''
  const actor   = params.actor?.trim()   || ''
  const from    = params.from            || ''
  const to      = params.to              || ''
  const hours   = parseAuditLogHours(params.hours)
  const page    = Math.max(1, parseInt(params.page ?? '1', 10) || 1)
  const offset  = (page - 1) * PAGE_SIZE

  const admin = createAdminClient()
  let query = admin
    .from('audit_log')
    .select('*', { count: 'exact' })
    .order('created_at', { ascending: false })

  if (q) query = query.like('action', `${q}%`)
  if (resource) {
    if (resource.includes(':')) {
      const [t, ...rest] = resource.split(':')
      const id = rest.join(':')
      if (t) query = query.eq('resource_type', t)
      if (id) query = query.ilike('resource_id', `%${id}%`)
    } else {
      query = query.ilike('resource_id', `%${resource}%`)
    }
  }
  if (actor) query = query.eq('actor_id', actor)
  const dateBounds = auditLogDateBounds(from, to, hours, getRequestNow())
  if (dateBounds.gte) query = query.gte('created_at', dateBounds.gte)
  if (dateBounds.lte) query = query.lte('created_at', dateBounds.lte)

  query = query.range(offset, offset + PAGE_SIZE - 1)

  const { data: rowsRaw, count } = await query
  const rows: AuditRow[] = ((rowsRaw ?? []) as Record<string, unknown>[]).map((r) => ({
    id:            String(r.id ?? ''),
    created_at:    String(r.created_at ?? ''),
    actor_id:      r.actor_id as string | null,
    actor_email:   r.actor_email as string | null,
    actor_role:    String(r.actor_role ?? ''),
    action:        String(r.action ?? ''),
    resource_type: r.resource_type as string | null,
    resource_id:   r.resource_id as string | null,
    ip:            r.ip as string | null,
    user_agent:    r.user_agent as string | null,
    metadata:      r.metadata as Record<string, unknown> | null,
    fmtTime:       formatPhtDateTime(String(r.created_at ?? ''), 'medium'),
  }))
  const total = count ?? 0
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))

  // Distinct actors over the last 90 days, for the filter dropdown. A single
  // SELECT DISTINCT in the DB (audit_log_distinct_actors RPC) — the 90-day
  // window holds ~20k rows, far past PostgREST's 1000-row cap, so the old raw
  // select silently missed actors. Admin-only RPC, via the service-role client.
  const ninetyDaysAgo = new Date(getRequestNow() - 90 * 24 * 60 * 60 * 1000).toISOString()
  const { data: actorRows } = await admin.rpc('audit_log_distinct_actors', { p_since: ninetyDaysAgo })

  const actorOptions = ((actorRows ?? []) as Array<{ actor_id: string | null; actor_email: string | null; actor_role: string | null }>)
    .filter((r) => !!r.actor_id)
    .map((r) => ({ id: r.actor_id as string, email: r.actor_email, role: r.actor_role }))
    .sort((a, b) => (a.email ?? a.id).localeCompare(b.email ?? b.id))

  function pageHref(p: number): string {
    const sp = new URLSearchParams()
    if (q)        sp.set('q', q)
    if (resource) sp.set('resource', resource)
    if (actor)    sp.set('actor', actor)
    if (from)     sp.set('from', from)
    if (to)       sp.set('to', to)
    if (hours)    sp.set('hours', String(hours))
    if (p > 1)    sp.set('page', String(p))
    const qs = sp.toString()
    return `/dashboard/admin/audit-log${qs ? `?${qs}` : ''}`
  }

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-5')}>
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <SettingsSectionTabs isSuperAdmin={ctx.isSuperAdmin} isDepartmentManager={!!access?.isDepartmentManager} />
          <p className="text-sm text-gray-500 mt-1">
            Every staff action and sensitive-data access. Read-only — under RA 10173 (Data Privacy Act of 2012), this record cannot be edited.
          </p>
        </div>
        <a
          href="/dashboard/admin/audit-log/dtr-confirmations"
          className={cn(TAP_MD, 'inline-flex items-center text-xs px-3 py-1.5 rounded border border-gray-300 bg-white text-gray-700 hover:bg-gray-50 whitespace-nowrap')}
        >
          DTR confirmations →
        </a>
      </div>

      <StoragePanel />

      <AuditLogFilters actors={actorOptions} />

      <AuditLogTableClient rows={rows} />

      <div className="flex items-center justify-between text-xs text-gray-500">
        <span>
          {total === 0
            ? '0 rows'
            : `${offset + 1}–${Math.min(offset + PAGE_SIZE, total)} of ${total.toLocaleString()}`}
        </span>
        <div className="flex items-center gap-2">
          <Link
            href={pageHref(Math.max(1, page - 1))}
            aria-disabled={page <= 1}
            className={cn(TAP_MD, `inline-flex items-center px-2 py-1 border border-gray-300 rounded-md hover:bg-gray-50 ${page <= 1 ? 'pointer-events-none opacity-40' : ''}`)}
          >
            ‹ Prev
          </Link>
          <span className="tabular-nums">Page {page} of {totalPages}</span>
          <Link
            href={pageHref(Math.min(totalPages, page + 1))}
            aria-disabled={page >= totalPages}
            className={cn(TAP_MD, `inline-flex items-center px-2 py-1 border border-gray-300 rounded-md hover:bg-gray-50 ${page >= totalPages ? 'pointer-events-none opacity-40' : ''}`)}
          >
            Next ›
          </Link>
        </div>
      </div>
    </div>
  )
}
