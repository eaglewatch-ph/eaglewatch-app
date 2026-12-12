import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser, activeRoles } from '@/lib/auth'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { soundoffHistoryScope } from '@/lib/soundoff/history-scope'
import { batchedAnchorResolver } from '@/lib/soundoff/edit-lock'
import { actionWriteDeps, coversFromWindows, soundoffWriteRights, type CoverageWindow, type WriteIdentity } from '@/lib/soundoff/staff-write-access'
import { sessionControls, type LegRights, type SessionControls } from '@/lib/soundoff/session-controls'
import { redirect } from 'next/navigation'
import { Plus } from 'lucide-react'
import DraftResumePill from '@/components/forms/DraftResumePill'
import GuardSoundoffFilters, { type FilterOption } from './GuardSoundoffFilters'
import PageSizeSelect from '@/components/PageSizeSelect'
import SessionRow, { SessionCard } from './SessionRow'
import GuardSoundoffBulkProvider, { BulkHeaderCheckbox } from './GuardSoundoffBulk'
import { pairSoundoffs, type SoundoffRowMin, type GuardMeta, type DetachmentMeta } from '@/lib/soundoff/pair'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { PullToRefreshShell } from '@/components/reports/PullToRefreshShell'
import { TAP_MD } from '@/lib/ui/tap-target'
import { validateRawExportWindow } from '@/lib/export/raw-window'
import { UUID_RE } from '@/lib/uuid'
import {
  applySoundoffWindow, loadHistoryScopeDetachmentIds, loadClientHistoryDetachments, loadSaDetachmentIds, resolveHistoryDetachmentIds,
} from '@/lib/soundoff/history-filter'

export const metadata = { title: 'Sound-off History' }


export const revalidate = 30

const PAGE_SIZE_OPTIONS = [10, 25, 50, 100]
const DEFAULT_PAGE_SIZE = 10

// Wider raw window so cross-page pairing works. Each session uses 1–2 rows;
// 1500 events comfortably covers ~750 sessions which is far past any
// reasonable visible page size for a single user filter.
//
// NOTE: this is deliberately ABOVE PostgREST's 1000-row response ceiling, so it
// cannot be expressed as `.limit(1500)` — the ceiling wins silently and you get
// 1000 (which is what this page did until now, on every branch). It has to be
// paged, hence `{ maxRows: RAW_FETCH_LIMIT }` below. Bounded paging, not
// unbounded fetchAllRows: the live table is ~30k rows and the unfiltered admin
// view would otherwise page through all of it.
const RAW_FETCH_LIMIT = 1500

interface SearchParams {
  client?: string
  det?: string
  from?: string
  to?: string
  sa?: string
  page?: string
  pageSize?: string
}

export default async function GuardSoundoffHistoryPage({
  searchParams,
}: {
  searchParams?: Promise<SearchParams>
}) {
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  const sp = (await searchParams) ?? {}
  const page = Math.max(1, parseInt(sp.page ?? '1', 10) || 1)
  const pageSize = (() => {
    const n = parseInt(sp.pageSize ?? String(DEFAULT_PAGE_SIZE), 10) || DEFAULT_PAGE_SIZE
    return PAGE_SIZE_OPTIONS.includes(n) ? n : DEFAULT_PAGE_SIZE
  })()

  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  // Active roles only: an inactive profile reads and writes nothing here.
  const roles = activeRoles(profile)
  const { canSeeAll, scopeToAssigned, isTrueAdmin, isGuard } = soundoffHistoryScope(roles)

  // Supervisors and Security Assistants only see sound-offs from the
  // detachments they're assigned to (true admins see everything). Scope =
  // their `detachment_supervisors` rows, resolved via the canonical
  // user→employee lookup (handles linked / promoted accounts), plus every
  // detachment of a client they head as a head SA.
  // The READ scope also takes in the stores the viewer COVERS (RLS keeps those rows date-limited to the window); `ownSiteIds`
  // (assignments + head clients only) is what the write rights use, so covering never widens an edit / delete.
  const historyScope = scopeToAssigned ? await loadHistoryScopeDetachmentIds(supabase, user.id) : null
  const scopedDetachmentIds: string[] | null = historyScope ? historyScope.scoped : null
  const ownSiteIds: string[] = historyScope ? historyScope.assigned : []

  // Filter dropdown options + ALL SA assignments (used to render the
  // "Security Assistant" column for every detachment).
  const [
    { data: clientsData },
    { data: detachmentsData },
    { data: supervisorsData },
    { data: saAssignmentsData },
  ] = canSeeAll
    ? await Promise.all([
        supabase.from('clients').select('id, name').order('name'),
        supabase.from('detachments').select('id, name, client_id').neq('status', 'terminated' as never).order('name'),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (supabase as any).from('detachment_supervisors')
          .select('employee_id, employees!inner(id, full_name)')
          .order('employees(full_name)'),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (supabase as any).from('detachment_supervisors')
          .select('detachment_id, employees!inner(full_name)')
          .eq('position', 'Security Assistant'),
      ])
    : [{ data: [] }, { data: [] }, { data: [] }, { data: [] }]

  const clients: FilterOption[] = (clientsData ?? []) as FilterOption[]
  const detachments: FilterOption[] = (detachmentsData ?? []) as FilterOption[]
  const supervisors: FilterOption[] = (() => {
    const seen = new Map<string, string>()
    for (const r of (supervisorsData ?? []) as Array<{ employee_id: string; employees: { id: string; full_name: string | null } | null }>) {
      const e = r.employees
      if (!e || !e.id) continue
      if (!seen.has(e.id)) seen.set(e.id, e.full_name ?? 'Unnamed')
    }
    return [...seen.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))
  })()

  // Map: detachment_id → SA full name (for the new column on every row)
  const saByDetachment = new Map<string, string>()
  for (const a of (saAssignmentsData ?? []) as Array<{ detachment_id: string; employees: { full_name: string | null } | null }>) {
    if (a.detachment_id && a.employees?.full_name && !saByDetachment.has(a.detachment_id)) {
      saByDetachment.set(a.detachment_id, a.employees.full_name)
    }
  }

  // Resolve which detachments to constrain the soundoff query to, based on filters.
  // The rule is shared with the raw CSV export (lib/soundoff/history-filter.ts).
  const effectiveDetIds = resolveHistoryDetachmentIds({
    det: sp.det,
    client: sp.client,
    // The client filter also reaches stores that have since closed (served in the From..To window); the dropdown above stays active-only.
    clientDetachments: canSeeAll && sp.client && UUID_RE.test(sp.client) && !sp.det ? await loadClientHistoryDetachments(supabase, sp.client, sp) : [],
    saDetachmentIds: sp.sa ? await loadSaDetachmentIds(supabase, sp.sa) : null,
    scopedDetachmentIds,
  })

  // Fetch raw soundoff events. Pairing happens in JS so we need a wider
  // window than `pageSize`; cross-page session boundaries break pagination
  // otherwise.
  type RawRow = SoundoffRowMin & {
    employees: { id: string; full_name: string; guard_code: string | null; position: string | null } | null
    detachments: { id: string; name: string; city: string | null; client_id: string | null } | null
  }

  let rawRows: RawRow[] = []
  if (canSeeAll) {
    // Fresh builder per call — Supabase builders are single-use.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const buildQuery = (): any => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let q = (supabase as any)
        .from('guard_soundoffs')
        .select(`
          id, type, shift, hours_rendered, photo_url, photo_lost_at, photo_lost_reason, latitude, longitude, submitted_at, updated_at, submitted_by, filed_on_behalf, detachment_id,
          guard_id,
          employees!guard_id(id, full_name, guard_code, position),
          detachments!detachment_id(id, name, city, client_id)
        `)
        .is('deleted_at', null)
        .order('submitted_at', { ascending: false })
      return applySoundoffWindow(q, sp.from, sp.to)
    }

    // Picking a CLIENT in the filter bar sets `effectiveDetIds` to that
    // client's whole detachment list — 223 for McDonald's — which overruns the
    // query string Vercel will forward, so the filter silently applies to only
    // part of the list. Chunk it, then re-sort the merged rows and re-apply the
    // limit: each chunk returns its own newest-N, and the global newest-N is a
    // subset of the union of those, so sort-then-slice recovers the right page.
    let data: RawRow[]
    if (effectiveDetIds === null) {
      data = await fetchAllRows<RawRow>(buildQuery, 1000, { maxRows: RAW_FETCH_LIMIT })
    } else {
      // selectAllInChunks, not selectInChunks: the row count IS the pairing
      // window here, and selectInChunks drops a failed chunk's rows silently —
      // the same symptom as the truncation this chunking exists to fix.
      const merged = await selectAllInChunks<RawRow>(effectiveDetIds, (chunk) =>
        buildQuery().in('detachment_id', chunk), { maxRows: RAW_FETCH_LIMIT })
      merged.sort((a, b) => String(b.submitted_at).localeCompare(String(a.submitted_at)))
      data = merged.slice(0, RAW_FETCH_LIMIT)
    }
    rawRows = data.map((r) => ({ ...r, owner_id: (r as unknown as { guard_id: string }).guard_id }))
  } else {
    // Own history. The busiest filer has ~193 events, so this still issues
    // exactly one request today — but it carried the same unenforceable
    // `.limit(1500)`, and would have begun dropping events past 1000 with no
    // signal as filing volume grows.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const buildOwnQuery = (): any => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let q = (supabase as any)
        .from('guard_soundoffs')
        .select(`
          id, type, shift, hours_rendered, photo_url, photo_lost_at, photo_lost_reason, latitude, longitude, submitted_at, updated_at, submitted_by, filed_on_behalf, detachment_id,
          guard_id,
          detachments!detachment_id(id, name, city, client_id)
        `)
        .eq('submitted_by', user.id)
        .is('deleted_at', null)
        .order('submitted_at', { ascending: false })
      return applySoundoffWindow(q, sp.from, sp.to)
    }
    const data = await fetchAllRows<RawRow>(buildOwnQuery, 1000, { maxRows: RAW_FETCH_LIMIT })
    rawRows = data.map((r) => ({
      ...r,
      employees: null,
      owner_id: (r as unknown as { guard_id: string }).guard_id,
    }))
  }

  // Build lookup maps consumed by pairSoundoffs.
  const ownerById = new Map<string, GuardMeta>()
  const detachmentById = new Map<string, DetachmentMeta>()
  for (const r of rawRows) {
    if (r.employees && !ownerById.has(r.employees.id)) {
      ownerById.set(r.employees.id, {
        id: r.employees.id,
        full_name: r.employees.full_name ?? '—',
        guard_code: r.employees.guard_code,
        position: r.employees.position,
      })
    } else if (!ownerById.has(r.owner_id)) {
      ownerById.set(r.owner_id, { id: r.owner_id, full_name: '—', guard_code: null, position: null })
    }
    if (r.detachments && !detachmentById.has(r.detachments.id)) {
      detachmentById.set(r.detachments.id, {
        id: r.detachments.id,
        name: r.detachments.name,
        city: r.detachments.city,
      })
    }
  }

  const sessions = pairSoundoffs({ rows: rawRows, ownerById, detachmentById, saByDetachment })

  // Paginate sessions (post-pairing).
  const totalCount = sessions.length
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize))
  const safePage = Math.min(page, totalPages)
  const start = (safePage - 1) * pageSize
  const pageSessions = sessions.slice(start, start + pageSize)

  // Per-leg write rights (lib/soundoff/staff-write-access) for the sessions on THIS page, computed once: the admin tier; the
  // viewer's own reports; an active SA / supervisor at their own sites (the anchoring row's site too); a covering supervisor
  // inside the window (EDIT only). A staff leg's anchor is resolved authoritatively with the service role — never from the
  // pairing shown here, which can miss the Start (date filter, other page). The actions re-check every right.
  const identity: WriteIdentity = { userId: user.id, active: profile?.status === 'active', roles, ownSiteIds }
  let coverageWindows: CoverageWindow[] = []
  if (identity.active && roles.includes('supervisor') && !isTrueAdmin) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: winRows, error: winError } = await (supabase as any).rpc('viewer_coverage_windows')
    // A failed read is NO cover right (the read scope above already failed closed on its own RPC).
    if (winError) console.warn('[soundoff-history] coverage windows read failed', { error: winError })
    else coverageWindows = (winRows ?? []) as CoverageWindow[]
  }
  const legRows = pageSessions.flatMap((s) => [s.start, s.end, s.day_off].filter((r): r is NonNullable<typeof r> => !!r))
  const writeRows = legRows.map((r) => ({
    id: r.id, guard_id: r.guard_id ?? r.owner_id, type: r.type, detachment_id: r.detachment_id,
    submitted_at: r.submitted_at, submitted_by: r.submitted_by, filed_on_behalf: r.filed_on_behalf,
  }))
  // Anchors for the page's legs come from ONE read per distinct guard (batchedAnchorResolver), not two queries per End leg (#2225);
  // the same answers as the per-row resolveAnchor the actions use.
  const writeDeps = hasAdminClient()
    ? (() => {
        const admin = createAdminClient()
        return { ...actionWriteDeps(supabase, admin), anchorOf: batchedAnchorResolver(admin, writeRows), covers: coversFromWindows(coverageWindows) }
      })()
    : { anchorOf: async () => null, covers: coversFromWindows(coverageWindows) }
  const legRights: Map<string, LegRights> = await soundoffWriteRights(identity, writeRows, writeDeps)
  const controlsByKey = new Map<string, SessionControls>(pageSessions.map((s) => [s.key, sessionControls(s, legRights)]))

  // Bulk soft-delete (admin / SA view only). A selectable unit is a duty session; selecting it moves ALL of its underlying
  // guard_soundoffs rows to Trash. Only sessions whose EVERY leg the viewer may bulk delete (admin, or their own report) are
  // selectable — a staff leg (own-site / cover) is a per-row History action, never bulk; softDeleteOwned re-enforces this.
  const bulkEnabled = canSeeAll
  const bulkOrderedKeys: string[] = []
  const bulkIdsByKey: Record<string, string[]> = {}
  if (bulkEnabled) {
    for (const s of pageSessions) {
      if (!controlsByKey.get(s.key)?.bulkSelectable) continue
      bulkOrderedKeys.push(s.key)
      bulkIdsByKey[s.key] = [s.start, s.end, s.day_off].filter((r): r is NonNullable<typeof r> => !!r).map((r) => r.id)
    }
  }

  function buildPageHref(nextPage: number, nextSize?: number): string {
    const params = new URLSearchParams()
    if (sp.client) params.set('client', sp.client)
    if (sp.det)    params.set('det', sp.det)
    if (sp.from)   params.set('from', sp.from)
    if (sp.to)     params.set('to', sp.to)
    if (sp.sa)     params.set('sa', sp.sa)
    params.set('page', String(nextPage))
    params.set('pageSize', String(nextSize ?? pageSize))
    return `?${params.toString()}`
  }

  // Raw CSV of exactly this view's filters (staff view only). It needs a bounded
  // window — the route refuses anything over 93 days — so without a valid From/To
  // the button explains itself instead of linking to a 400.
  const exportWindow = validateRawExportWindow(sp.from, sp.to)
  const exportHref = (() => {
    const params = new URLSearchParams()
    if (sp.client) params.set('client', sp.client)
    if (sp.det)    params.set('det', sp.det)
    if (sp.from)   params.set('from', sp.from)
    if (sp.to)     params.set('to', sp.to)
    if (sp.sa)     params.set('sa', sp.sa)
    return `/dashboard/reports/guard/soundoff/export?${params.toString()}`
  })()

  return (
    <div className="p-6 space-y-5">
      <div className="flex items-start justify-between">
        <div>
          <h1 className="text-xl font-bold text-gray-900">Sound-off History</h1>
          <p className="text-sm text-gray-500 mt-0.5">
            {scopeToAssigned
              ? `${totalCount} duty session${totalCount === 1 ? '' : 's'} from your assigned detachments.`
              : canSeeAll
                ? `${totalCount} duty session${totalCount === 1 ? '' : 's'} across all detachments.`
                : `${totalCount} duty session${totalCount === 1 ? '' : 's'}.`}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {canSeeAll && (exportWindow.ok ? (
            <a
              href={exportHref}
              className={`inline-flex items-center px-3 py-1.5 text-sm font-medium rounded-lg border border-gray-300 bg-white text-gray-700 hover:bg-gray-50 ${TAP_MD}`}
            >
              Export CSV
            </a>
          ) : (
            <>
              <span className="hidden sm:inline text-xs text-gray-400">Pick a From–To range (up to 93 days) to export</span>
              <span
                aria-disabled="true"
                title={exportWindow.error}
                className={`inline-flex items-center px-3 py-1.5 text-sm font-medium rounded-lg border border-gray-200 bg-gray-50 text-gray-400 cursor-not-allowed ${TAP_MD}`}
              >
                Export CSV
              </span>
            </>
          ))}
          {isGuard && (
            <Link
              href="/dashboard/reports/guard/soundoff/new"
              className={`inline-flex items-center px-3 py-1.5 text-sm font-medium rounded-lg text-white ${TAP_MD}`}
              style={{ backgroundColor: '#0F172A' }}
            >
              + New Sound-off
            </Link>
          )}
        </div>
      </div>

      {isGuard && (
        <DraftResumePill formId="guard-soundoff" userId={user.id} resumeHref="/dashboard/reports/guard/soundoff/new" />
      )}

      {canSeeAll && (
        <GuardSoundoffFilters
          clients={clients}
          detachments={detachments}
          supervisors={supervisors}
        />
      )}

      <PullToRefreshShell>
      <GuardSoundoffBulkProvider enabled={bulkEnabled} orderedKeys={bulkOrderedKeys} idsByKey={bulkIdsByKey}>
      {/* Mobile (<md): stacked session cards — the 1400px banded table can't be
          panned comfortably on a phone. */}
      <div className="md:hidden space-y-3">
        {pageSessions.map((s, i) => (
          <SessionCard
            key={s.key}
            session={s}
            index={start + i}
            canSeeAll={canSeeAll}
            controls={controlsByKey.get(s.key)!}
          />
        ))}
        {pageSessions.length === 0 && (
          <div className="rounded-xl border border-dashed border-gray-200 bg-white px-4 py-10 text-center text-sm text-gray-400">
            No submissions found.
          </div>
        )}
      </div>

      {/* Desktop (md+): full banded table */}
      <div className="hidden md:block bg-white rounded-xl border border-gray-200 overflow-hidden">
        <div className="overflow-x-auto overscroll-x-contain">
          <table className="w-full text-sm min-w-[1400px]">
            <thead>
              {/* Top header row — Sound-off has subgroups for Start of Duty / End of Duty */}
              <tr style={{ backgroundColor: '#0F172A' }} className="text-white">
                <th rowSpan={3} className="text-left px-3 py-3 text-xs font-semibold uppercase tracking-widest w-10 border-r border-white/10 whitespace-nowrap"><BulkHeaderCheckbox />#</th>
                {canSeeAll && (
                  <th rowSpan={3} className="text-left px-4 py-3 text-xs font-semibold uppercase tracking-widest whitespace-nowrap border-r border-white/10">Guard</th>
                )}
                <th rowSpan={3} className="text-left px-4 py-3 text-xs font-semibold uppercase tracking-widest whitespace-nowrap border-r border-white/10">Detachment</th>
                <th rowSpan={3} className="text-left px-4 py-3 text-xs font-semibold uppercase tracking-widest whitespace-nowrap border-r border-white/10">Security Assistant</th>
                <th rowSpan={3} className="text-center px-4 py-3 text-xs font-semibold uppercase tracking-widest border-r border-white/10">Shift</th>
                <th rowSpan={3} className="text-center px-4 py-3 text-xs font-semibold uppercase tracking-widest border-r border-white/10">Hrs</th>
                <th colSpan={8} className="text-center px-4 py-2 text-xs font-semibold uppercase tracking-widest border-b border-white/10">
                  Sound-off
                </th>
                <th rowSpan={3} className="text-right px-4 py-3 text-xs font-semibold uppercase tracking-widest whitespace-nowrap border-l border-white/10">Action</th>
              </tr>
              <tr style={{ backgroundColor: '#1E293B' }} className="text-white">
                <th colSpan={4} className="text-center px-4 py-2 text-[11px] font-semibold uppercase tracking-widest border-r border-white/10">Start of Duty</th>
                <th colSpan={4} className="text-center px-4 py-2 text-[11px] font-semibold uppercase tracking-widest border-r border-white/10">End of Duty</th>
              </tr>
              <tr style={{ backgroundColor: '#334155' }} className="text-white">
                {/* Start subgroup leaf headers */}
                <th className="text-left px-3 py-2 text-[10px] font-semibold uppercase tracking-widest">Date / Time</th>
                <th className="text-left px-3 py-2 text-[10px] font-semibold uppercase tracking-widest">Photo</th>
                <th className="text-left px-3 py-2 text-[10px] font-semibold uppercase tracking-widest">GPS</th>
                <th className="text-left px-3 py-2 text-[10px] font-semibold uppercase tracking-widest border-r border-white/10">Risk</th>
                {/* End subgroup leaf headers */}
                <th className="text-left px-3 py-2 text-[10px] font-semibold uppercase tracking-widest">Date / Time</th>
                <th className="text-left px-3 py-2 text-[10px] font-semibold uppercase tracking-widest">Photo</th>
                <th className="text-left px-3 py-2 text-[10px] font-semibold uppercase tracking-widest">GPS</th>
                <th className="text-left px-3 py-2 text-[10px] font-semibold uppercase tracking-widest">Risk</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {pageSessions.map((s, i) => (
                <SessionRow
                  key={s.key}
                  session={s}
                  index={start + i}
                  isTrueAdmin={isTrueAdmin}
                  canSeeAll={canSeeAll}
                  controls={controlsByKey.get(s.key)!}
                />
              ))}
              {pageSessions.length === 0 && (
                <tr>
                  <td colSpan={canSeeAll ? 15 : 14} className="px-4 py-10 text-center text-gray-400">
                    No submissions found.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
      </GuardSoundoffBulkProvider>

      {/* Pagination — shared by the card + table views */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 rounded-xl border border-gray-200 text-xs text-gray-500 bg-gray-50">
          <p>
            {totalCount === 0
              ? '0'
              : `${start + 1}–${Math.min(start + pageSize, totalCount)}`}{' '}
            of {totalCount}
          </p>
          <div className="flex items-center gap-2">
            <label>Rows per page</label>
            <PageSizeSelect value={pageSize} options={PAGE_SIZE_OPTIONS} />
            {safePage > 1 ? (
              <Link
                href={buildPageHref(safePage - 1)}
                className={`inline-flex items-center px-2.5 py-1 border border-gray-300 rounded-md hover:bg-white transition-colors ${TAP_MD}`}
              >
                ‹ Prev
              </Link>
            ) : (
              <span className="px-2.5 py-1 border border-gray-200 rounded-md text-gray-300">‹ Prev</span>
            )}
            <span className="tabular-nums">Page {safePage} of {totalPages}</span>
            {safePage < totalPages ? (
              <Link
                href={buildPageHref(safePage + 1)}
                className={`inline-flex items-center px-2.5 py-1 border border-gray-300 rounded-md hover:bg-white transition-colors ${TAP_MD}`}
              >
                Next ›
              </Link>
            ) : (
              <span className="px-2.5 py-1 border border-gray-200 rounded-md text-gray-300">Next ›</span>
            )}
          </div>
        </div>
      </PullToRefreshShell>

      {/* Mobile FAB — thumb-reach shortcut to file a new sound-off.
          The header link still exists; this is an additional affordance for phones.
          tap-ok: h-14 w-14 (56px) is already well past the 44px minimum. */}
      {isGuard && (
        <Link
          href="/dashboard/reports/guard/soundoff/new"
          aria-label="File today's sound-off"
          className="fixed right-4 z-40 flex h-14 w-14 items-center justify-center rounded-full bg-slate-900 text-white shadow-lg md:hidden bottom-[max(1rem,env(safe-area-inset-bottom))]"
        >
          <Plus className="h-6 w-6" />
        </Link>
      )}
    </div>
  )
}
