// app/dashboard/admin/deployment/demand/page.tsx
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { redirect } from 'next/navigation'
import { TriangleAlert } from 'lucide-react'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { EmptyState } from '@/components/ui/empty-state'
import { Panel } from '@/components/ui/panel'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { PhtDate } from '@/components/datetime/PhtDate'
import DatePicker from './DatePicker'
import SnapshotNowButton from './SnapshotNowButton'
import DemandTable from './DemandTable'
import { clusterWithPools, makePoolOf, memberRowCluster } from '@/lib/demand/grouping'
import { aggregateClusterRow, sectionTotals } from '@/lib/demand/totals'
import { normalizeCity, sectionForCluster, type DemandSection } from '@/lib/demand/city-rules'
import type { Cluster, ClusterRow, DemandSnapshotRow, DetachmentRef, SupervisorAssignment } from '@/lib/demand/types'
import { isAdminRole, activeRolesOf } from '@/lib/roles'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectInChunksStrict } from '@/lib/supabase/chunked-in'

export const metadata = { title: 'Demand Chart' }


export const dynamic = 'force-dynamic'


type GroupKey = 'manpower' | 'relievers' | 'pending_out' | 'tags'
function parseExpanded(raw: string | undefined): GroupKey[] {
  if (!raw) return []
  const out: GroupKey[] = []
  for (const part of raw.split(',')) {
    const k = part.trim()
    if (k === 'manpower' || k === 'relievers' || k === 'pending_out' || k === 'tags') out.push(k)
  }
  return out
}

export default async function DemandPage({
  searchParams,
}: { searchParams: Promise<{ date?: string; expand?: string }> }) {
  const params = await searchParams
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  const roles = activeRolesOf(profile)
  if (!roles.includes('supervisor') && !isAdminRole(roles)) redirect('/dashboard')

  // Classification axis for the Snapshot button, computed ONCE here. This page
  // admits supervisors as well as admins, and snapshotNow pairs
  // requireSupervisorOrAdmin with requireSectionEdit('deployment') — which
  // waves every non-admin through (lib/admin-rbac/require.ts:33). Mirror that
  // exactly, or a bare canEditSection would take the button away from
  // supervisors, who have no classifications at all. Null access (impossible
  // past the redirect above) fails closed.
  const access = await getAdminAccess()
  const canEdit = access ? (!access.isAdmin || canEditSection(access, 'deployment')) : false

  const today = getRequestTodayPHT()
  // A cleared or hand-edited ?date= (the picker pushes `?date=` when its input is emptied) would reach PostgREST as a bad filter and
  // show a load failure that Retry can never fix: only a real calendar day (2026-02-30 and 9999-99-99 are not) is taken,
  // checked by building the day at noon UTC and reading it back (and year 0000, which JS round-trips but Postgres has no year 0 for); anything else means today.
  const asked = params.date
  const askedNoon = asked && /^\d{4}-\d{2}-\d{2}$/.test(asked) ? new Date(`${asked}T12:00:00Z`) : null
  const date = asked && askedNoon && !asked.startsWith('0000-') && !Number.isNaN(askedNoon.getTime()) && askedNoon.toISOString().slice(0, 10) === asked ? asked : today
  const isToday = date === today
  const initialExpanded = parseExpanded(params.expand)

  // Snapshots for the picked date — no .in() filter; alignment with detachments happens via the snapshotsById
  // lookup below (filtering by 500+ UUIDs in .in() exceeds PostgREST URL limits). Paged: a day's rows are close to
  // the 1,000-row response cap and rows past it would vanish silently.
  // A failed read is shown as a failure (Retry), never as "no snapshot" or an empty grid: the first would invite a needless
  // second snapshot, the others a wrong answer.
  let snapshots: DemandSnapshotRow[] = []
  let readFailed = false
  try {
    snapshots = await fetchAllRows<DemandSnapshotRow>(() =>
      (supabase as any)
        .from('demand_snapshots')
        // `*, gd_dow_reductions:gd_weekly_reduction` returns every column (the pool_* columns included) AND
        // exposes the legacy `gd_weekly_reduction` field under the clearer `gd_dow_reductions` alias the app
        // reads today. DB column rename is deferred — would require rewriting the demand RPCs.
        .select('*, gd_dow_reductions:gd_weekly_reduction')
        .eq('snapshot_date', date),
    )
  } catch (snapsErr) {
    console.error('[demand] demand_snapshots query failed', { error: snapsErr })
    readFailed = true
  }
  const snapshotsById = new Map(snapshots.map((s) => [s.detachment_id, s]))

  // Detachments. Today and future days: live ones only (not terminated, end_date not lapsed). A PAST day also
  // shows detachments terminated since — a stamped pool still includes its now-terminated main or sub — so the
  // query drops the status / end-date restriction and keeps those active on the date or holding a snapshot row.
  // Paged for the same 1,000-row-cap reason.
  const isPast = date < today
  let detsRaw: any[] = []
  try {
    detsRaw = await fetchAllRows<any>(() => {
      const q = (supabase as any)
        .from('detachments')
        .select('id, name, area, reliever_ratio, end_date, status, city, client_id, parent_detachment_id, clients(name)')
      return isPast ? q : q.or(`end_date.is.null,end_date.gte.${date}`).neq('status', 'terminated')
    })
  } catch (detsErr) {
    console.error('[demand] detachments query failed', { error: detsErr })
    readFailed = true
  }
  const detachments: DetachmentRef[] = detsRaw
    .filter((d) => d.area === 'NCR' || d.area === 'Luzon' || d.area === 'Visayas' || d.area === 'Mindanao')
    .filter((d) => !isPast || snapshotsById.has(d.id) || (d.status !== 'terminated' && (d.end_date == null || d.end_date >= date)))
    .map((d) => ({
      id: d.id,
      name: d.name,
      area: d.area,
      reliever_ratio: d.reliever_ratio,
      client_id: d.client_id ?? null,
      client_name: d.clients?.name ?? null,
    }))
  const detachmentsById = new Map(detachments.map((d) => [d.id, d]))
  const detachmentIds = detachments.map((d) => d.id)
  const citiesByDetachmentId: Record<string, string> = {}
  for (const d of detsRaw as { id: string; city: string | null }[]) {
    const norm = normalizeCity(d.city)
    if (norm) citiesByDetachmentId[d.id] = norm
  }

  // Supervisor assignments — fetch all (paged), filter client-side to detachmentIds
  // (500-UUID .in() exceeds PostgREST URL limits). A failed read blocks the grid: without the links every multi-store
  // grouping silently falls apart.
  const detIdSet = new Set(detachmentIds)
  let assignsRaw: any[] = []
  try {
    assignsRaw = await fetchAllRows<any>(() =>
      (supabase as any)
        .from('detachment_supervisors')
        .select('detachment_id, employee_id, position, employees!inner(employee_type)'),
    )
  } catch (assignsErr) {
    console.error('[demand] detachment_supervisors query failed', { error: assignsErr })
    readFailed = true
  }
  const assignments: SupervisorAssignment[] = assignsRaw
    .filter((r) => detIdSet.has(r.detachment_id))
    .map((r) => ({
      detachment_id: r.detachment_id,
      employee_id: r.employee_id,
      employee_type: r.employees.employee_type,
      position: r.position,
    }))

  const hasData = snapshots.length > 0

  // Cluster + aggregate
  // Atoms before clusters: a sub rides with its main. The pool is the ROW's stamp (the pool at compute time), so a
  // past day keeps its historic pooling after a link, ratio or termination change; today's live parent link only
  // fills in where today's row is still legacy (launch day).
  const poolOf = makePoolOf({
    stamps: new Map(snapshots.map((s) => [s.detachment_id, s.pool_detachment_id])),
    isToday,
    parentOf: new Map(((detsRaw ?? []) as { id: string; parent_detachment_id: string | null }[]).map((d) => [d.id, d.parent_detachment_id])),
    loadedIds: detIdSet,
  })
  const clusters = clusterWithPools(detachments, assignments, poolOf)

  // Fetch SA names (for McDo cluster label override) plus guards (for top-streak)
  const saIds = Array.from(new Set(clusters.map((c) => c.saEmployeeId).filter(Boolean))) as string[]
  const saNamesById: Record<string, string> = {}
  let saNamesFailed = false
  if (saIds.length) {
    let sas: { id: string; full_name: string }[] = []
    try {
      sas = await selectInChunksStrict<{ id: string; full_name: string }>(saIds, (chunk) =>
        (supabase as any).from('employees').select('id, full_name').in('id', chunk),
      )
    } catch (sasErr) {
      console.error('[demand] SA names query failed', { error: sasErr })
      saNamesFailed = true
    }
    for (const s of sas) saNamesById[s.id] = s.full_name
  }

  // Cluster label override: when all members share one client AND the cluster
  // has multiple stores AND has an SA assigned, replace the joined name list
  // with "{Client} - {SA full name}". A short alias maps "McDonalds" → "McDo".
  const CLIENT_DISPLAY_ALIAS: Record<string, string> = {
    'McDonalds': 'McDo',
  }
  for (const c of clusters) {
    if (c.clientNames.length !== 1) continue
    if (c.detachmentIds.length <= 1) continue
    if (!c.saEmployeeId || !saNamesById[c.saEmployeeId]) continue
    const clientName = c.clientNames[0]
    const display = CLIENT_DISPLAY_ALIAS[clientName] ?? clientName
    c.label = `${display} - ${saNamesById[c.saEmployeeId]}`
  }

  const allRows: ClusterRow[] = clusters.map((c) => {
    const row = aggregateClusterRow(c, detachmentsById, snapshotsById)
    // Multi-detachment (supervisor) clusters get a per-member breakdown so the
    // row can expand to show each store with its own numbers. Singleton
    // clusters have nothing to expand and are left without memberRows.
    if (c.detachmentIds.length > 1) {
      row.memberRows = c.detachmentIds
        .map((detId) => {
          const memberCluster = memberRowCluster(c, detId, detachmentsById, poolOf)
          return aggregateClusterRow(memberCluster, detachmentsById, snapshotsById)
        })
        .sort((a, b) => a.cluster.label.localeCompare(b.cluster.label))
    }
    return row
  })

  // After the 4-tier area migration (2026-05-06) `area` IS the section.
  function rowSection(r: ClusterRow): DemandSection {
    return sectionForCluster(r.cluster.area, '')
  }
  const ncrRows = allRows.filter((r) => rowSection(r) === 'NCR')
  const luzonRows = allRows.filter((r) => rowSection(r) === 'Luzon')
  const visayasRows = allRows.filter((r) => rowSection(r) === 'Visayas')
  const mindanaoRows = allRows.filter((r) => rowSection(r) === 'Mindanao')

  const ncrTotal = sectionTotals(ncrRows)
  const luzonTotal = sectionTotals(luzonRows)
  const visayasTotal = sectionTotals(visayasRows)
  const mindanaoTotal = sectionTotals(mindanaoRows)
  const grandTotal = sectionTotals(allRows)

  return (
    <div className={cn(WIDE_PAGE, 'py-4 sm:py-6 space-y-6')}>
      <PageHeading
        title="Demand Chart"
        caption="Guards needed against guards on duty, by detachment, for one day."
        action={isToday
          ? <SnapshotNowButton disabledReason={canEdit ? undefined : 'Read-only access for your classification'} />
          : <p className="text-sm text-muted-foreground">Snapshots can only be taken for today.</p>}
        secondary={<DatePicker value={date} />}
      />

      {saNamesFailed && !readFailed && hasData && (
        <Alert role="status" className="flex items-center gap-3 border-warning-border bg-warning-surface text-warning-fg-strong">
          <TriangleAlert aria-hidden="true" />
          <AlertDescription className="min-w-0 flex-1 break-words text-warning-fg-strong">
            Couldn&apos;t load supervisor names; some group names show store names instead.
          </AlertDescription>
        </Alert>
      )}

      {readFailed ? (
        <LoadFailedAlert what="the demand numbers" />
      ) : !hasData ? (
        <Panel>
          <EmptyState
            kind="nothing-yet"
            message={<>
              No demand snapshot for <PhtDate ymd={date} /> yet.
              {isToday && canEdit && <span className="mt-1 block text-xs">Press &ldquo;Snapshot now&rdquo; to generate today&rsquo;s rows.</span>}
            </>}
          />
        </Panel>
      ) : (
        <DemandTable
          ncrRows={ncrRows}
          luzonRows={luzonRows}
          visayasRows={visayasRows}
          mindanaoRows={mindanaoRows}
          ncrTotal={ncrTotal}
          luzonTotal={luzonTotal}
          visayasTotal={visayasTotal}
          mindanaoTotal={mindanaoTotal}
          grandTotal={grandTotal}
          citiesByDetachmentId={citiesByDetachmentId}
          initialExpanded={initialExpanded}
          userId={user.id}
        />
      )}
    </div>
  )
}
