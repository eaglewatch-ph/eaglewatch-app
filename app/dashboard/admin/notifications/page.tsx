// app/dashboard/admin/notifications/page.tsx
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { enrichUnifiedRows, UNIFIED_SELECT_COLS } from '@/lib/notifications/enrich-unified'
import InboxClient, { type InboxRow } from './InboxClient'
import InboxFilters from './InboxFilters'
import ExportCsvButton from '@/components/admin/queue-page/ExportCsvButton'
import MarkAllReadButton from './MarkAllReadButton'
import { cn } from '@/lib/utils'
import { DOCUMENT_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'

export const metadata = { title: 'Notification Center' }


export const dynamic = 'force-dynamic'

type Tab = 'action' | 'all' | 'archived'
type SearchParams = {
  tab?: Tab
  read?: 'unread' | 'read'
  severity?: string
  topic?: string
  detachment?: string
  source?: 'admin' | 'personal' | 'supervisor'
  q?: string
  page?: string
  per_page?: string
}

/** Rebuild query string from params object, overriding individual keys. */
function buildQs(base: Record<string, string | undefined>, overrides: Record<string, string>): string {
  const merged: Record<string, string> = {}
  for (const [k, v] of Object.entries(base)) {
    if (v !== undefined && v !== '') merged[k] = v
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined && v !== '') merged[k] = v
    else delete merged[k]
  }
  const params = new URLSearchParams()
  for (const [k, v] of Object.entries(merged)) {
    params.set(k, v)
  }
  const qs = params.toString()
  return qs ? `?${qs}` : ''
}

/** Apply the secondary filters (read, severity, topic, detachment, source, q) to any query. */
function applyFilters(
  query: any,
  { read, severity, topic, detachment, source, q }: Omit<SearchParams, 'tab' | 'page' | 'per_page'>,
) {
  if (read) query = query.eq('read_by_me', read === 'read')
  if (severity) query = query.eq('severity', severity)
  if (topic) query = query.eq('topic', topic)
  if (detachment) query = query.eq('detachment_id', detachment)
  if (source) query = query.eq('source', source)
  if (q) {
    const safe = q.replace(/[%_]/g, (m) => `\\${m}`)
    query = query.or(`title.ilike.%${safe}%,body.ilike.%${safe}%`)
  }
  return query
}

export default async function AdminNotificationsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>
}) {
  await requireAdmin()
  const sp = await searchParams

  const tab: Tab = (sp.tab === 'action' || sp.tab === 'archived') ? sp.tab : 'all'
  const perPage = Math.max(5, Number(sp.per_page) || 25)
  const page = Math.max(1, Number(sp.page) || 1)

  const supabase = await createClient()

  // ── Registry meta: topic filter options only (label map now inside enrichUnifiedRows) ──
  const { data: regRows } = await (supabase as any)
    .from('notification_registry')
    .select('source, key, topic')
  const topicOptions: string[] = [
    ...new Set((regRows ?? []).map((r: any) => r.topic).filter(Boolean) as string[]),
  ].sort()

  // ── Tab predicate (applied to an ALREADY-SELECTED query — .from() alone has
  //    no .eq(); you must .select() first to get a filter builder) ─────────────
  function applyTab(q: any, forTab: Tab) {
    if (forTab === 'action') return q.eq('action_required', true).eq('pending', true).eq('archived', false)
    if (forTab === 'archived') return q.eq('archived', true)
    return q.eq('archived', false)
  }

  // ── Main paginated query ─────────────────────────────────────────────────────
  let mainQuery = applyTab((supabase as any).from('v_notification_center').select(UNIFIED_SELECT_COLS, { count: 'exact' }), tab)
  mainQuery = applyFilters(mainQuery, sp)
  mainQuery = mainQuery
    .order('created_at', { ascending: false })
    .range((page - 1) * perPage, page * perPage - 1)

  // ── Tab badge counts: one RPC = one view scan (was 3 separate head-count
  //    scans; the RPC's filters mirror applyTab exactly) ──────────────────────
  const [{ data: countsData }, { data: rawRows, count: filteredTotal }] = await Promise.all([
    (supabase as any).rpc('notification_center_counts'),
    mainQuery,
  ])
  const countsRow = (Array.isArray(countsData) ? countsData[0] : countsData) ?? {}
  const actionCount = Number(countsRow.action_count ?? 0)
  const allCount = Number(countsRow.all_count ?? 0)
  const archivedCount = Number(countsRow.archived_count ?? 0)
  const total = filteredTotal ?? 0

  // ── Enrich all rows (detachment names, acknowledged_by, personal joins, hrefs) ──
  const rows: InboxRow[] = await enrichUnifiedRows(supabase, rawRows ?? [], true)

  // ── Pagination hrefs ────────────────────────────────────────────────────────
  const baseParams: Record<string, string | undefined> = {}
  if (tab !== 'all') baseParams.tab = tab
  if (sp.read) baseParams.read = sp.read
  if (sp.severity) baseParams.severity = sp.severity
  if (sp.topic) baseParams.topic = sp.topic
  if (sp.detachment) baseParams.detachment = sp.detachment
  if (sp.source) baseParams.source = sp.source
  if (sp.q) baseParams.q = sp.q
  if (sp.per_page) baseParams.per_page = sp.per_page

  const prevHref = page > 1 ? `/dashboard/admin/notifications${buildQs(baseParams, { page: String(page - 1) })}` : null
  const nextHref = page * perPage < total ? `/dashboard/admin/notifications${buildQs(baseParams, { page: String(page + 1) })}` : null

  // ── Tab link helper (preserves secondary filters, resets page) ─────────────
  function tabHref(t: Tab): string {
    const params: Record<string, string | undefined> = { ...baseParams }
    delete params.tab
    delete params.page
    if (t !== 'all') params.tab = t
    return `/dashboard/admin/notifications${buildQs(params, {})}`
  }

  // ── Active filter params (for form defaults) ────────────────────────────────
  // The filter form resubmits all values including current tab via hidden input.

  const tabCounts: Record<Tab, number> = {
    action: actionCount ?? 0,
    all: allCount ?? 0,
    archived: archivedCount ?? 0,
  }

  return (
    <div className={cn(DOCUMENT_PAGE, 'py-6')}>
      {/* Page header */}
      <div className="flex items-end justify-between flex-wrap gap-3 mb-5">
        <div>
          <h1 className="text-xl font-extrabold tracking-tight">Notifications</h1>
          {(tabCounts.action ?? 0) > 0 && (
            <p className="text-[13px] text-muted-foreground font-semibold mt-0.5">
              · {tabCounts.action} need{tabCounts.action === 1 ? 's' : ''} action
            </p>
          )}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <MarkAllReadButton />
          <ExportCsvButton exportPath="/dashboard/admin/notifications/export" />
          <Link
            href="/dashboard/admin/notifications/settings"
            className={cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-sm font-medium text-muted-foreground hover:bg-accent hover:text-foreground')}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <circle cx="12" cy="12" r="3"/>
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>
            </svg>
            Settings
          </Link>
        </div>
      </div>

      {/* Tab bar */}
      <nav className="flex gap-0.5 border-b border-border mb-4" aria-label="Notification tabs">
        {(['action', 'all', 'archived'] as Tab[]).map((t) => {
          const isActive = t === tab
          const count = tabCounts[t]
          const labels: Record<Tab, string> = { action: 'Action required', all: 'All', archived: 'Archived' }
          return (
            <Link
              key={t}
              href={tabHref(t)}
              className={cn(TAP_MD, [
                'inline-flex items-center px-3.5 py-2.5 text-[13px] font-semibold border-b-2 -mb-px transition-colors',
                isActive
                  ? 'border-foreground text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground',
              ].join(' '))}
              aria-current={isActive ? 'page' : undefined}
            >
              {labels[t]}
              {t === 'action' && count > 0 && (
                <span className="ml-1.5 inline-block bg-rose-600 text-white text-[10px] font-bold rounded-full px-1.5 py-0">{count}</span>
              )}
              {t !== 'action' && (
                <span className="ml-1.5 text-muted-foreground text-[11px]">{count}</span>
              )}
            </Link>
          )
        })}
      </nav>

      {/* Filter bar — shadcn Select + Input (token-driven, dark-mode-readable) */}
      <InboxFilters
        tab={tab}
        severity={sp.severity}
        read={sp.read}
        topic={sp.topic}
        source={sp.source}
        q={sp.q}
        topicOptions={topicOptions}
      />

      {/* Inbox list */}
      <InboxClient
        rows={rows}
        tab={tab}
        page={page}
        perPage={perPage}
        total={total}
        prevHref={prevHref}
        nextHref={nextHref}
      />
    </div>
  )
}
