import { Suspense } from 'react'
import { notFound } from 'next/navigation'
import { Skeleton } from '@/components/ui/skeleton'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin, getAuthUser } from '@/lib/auth'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import DetachmentForm from '../DetachmentForm'
import SubDetachmentsPanel, { type SubDetachmentRow } from './SubDetachmentsPanel'
import { loadSubCandidates } from './sub-candidates'
import type { ParentCandidate } from '@/lib/detachments/parent-matcher'
import { POOL_MEMBER_SELECT, poolStandingWithParent, type PoolMemberRow, type PoolStanding } from '@/lib/detachments/pools'
import { loadSubOnDuty, loadPooledRosterHref, applyOnDuty, shouldResolveRoster, type SubOnDuty } from './sub-on-duty'
import { loadSinglePostDominantClientIds } from '@/lib/detachments/single-post-clients'
import { loadOptionListOrEmpty } from '@/lib/option-lists/load'
import SupervisorsTab from './supervisors-tab/SupervisorsTab'
import AuthorizedManhoursPanel from './AuthorizedManhoursPanel'
import ShiftTimesEditor from './ShiftTimesEditor'
import PendingShiftChangesPanel from './PendingShiftChangesPanel'
import DetachmentShiftAuditTimeline from './DetachmentShiftAuditTimeline'
import FillRateSection from './FillRateSection'
import PinDetachmentButton from './PinDetachmentButton'
import Link from 'next/link'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import PrintDocumentsMenu from '@/components/detachment/PrintDocumentsMenu'
import { DetachmentHealthCard } from '@/components/detachment/DetachmentHealthCard'
import { DetachmentCommuteSummaryCard } from '@/components/detachment/DetachmentCommuteSummaryCard'
import Doc201RollupCard from '@/components/detachment/Doc201RollupCard'
import { DarEnrollmentSection } from '@/components/dashboard/DarEnrollmentSection'
import { computeDarReadiness } from '@/lib/dar/readiness'
import { classifyHoursOwnership } from '@/lib/dar/hours-ownership'
import { DarSetupChecklist } from '@/components/dashboard/DarSetupChecklist'
import { ArrivalSoundoffSection } from '@/components/dashboard/ArrivalSoundoffSection'
import { isArrivalSoundoffGloballyEnabled } from '@/lib/deployment-soundoff/enabled'
import { ARRIVAL_SETTINGS_KEYS, resolveArrivalDefaults } from '@/lib/deployment-soundoff/settings'
import { updateDetachment } from '../actions'
import { completenessScore, type RemediationRow } from '@/lib/detachments/remediation'
import { missingFieldItems } from '@/lib/detachments/remediation-targets'
import CompletenessBadge from '../CompletenessBadge'
import { getDetachmentScreeningRow, getClientScreeningCriteria } from '@/lib/screening/data'
import { resolveScreeningCriteria } from '@/lib/screening/resolve'
import { getPinnedDetachmentIds } from '@/lib/dashboard/actions/my-sites'
import { getCommanderSites } from '@/lib/promotion-order/commander'
import { collectDriftingStores, expectedShiftWindows, driftForShift } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { BulkResolveDriftBanner } from '@/app/dashboard/admin/master-lists/stores/BulkResolveDrift'
import { reconciledLabels } from '@/app/dashboard/admin/master-lists/stores/ReconciledChip'
import { getAdminAccess, canEditSection, canViewSection } from '@/lib/admin-rbac/access'
import { passesSectionView } from '@/lib/admin-rbac/require'
import { loadPostStoreType } from '@/lib/mcdo-stores/post-store-type'
import { createNudgeText } from '../new/create-nudge'
import type { Detachment, IdofEntry } from '@/types/master-lists'
import { DarCoverageSection } from '@/components/dashboard/DarCoverageSection'
import { CoverageExpiryBanner } from '@/components/admin/clients/CoverageExpiryBanner'
import { CreatedGeocodeBanner } from './CreatedGeocodeBanner'
import { ClipboardList } from 'lucide-react'
import { AssignedTrainingTracks } from './AssignedTrainingTracks'
import DetachmentExitTimingPanel from './DetachmentExitTimingPanel'
import DetachmentExperienceStockPanel from './DetachmentExperienceStockPanel'
import { detachmentNameForTitle } from '@/lib/page-titles'
import { IdofMismatchWidget } from '@/components/admin/IdofMismatchWidget'
import { countOpenSpecDifferences } from '@/lib/master-sheet/read'
import { loadSitePostsAndIdofs } from '@/lib/post-proposals/read'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { createAdminClient } from '@/lib/supabase/admin'
import { batchIdToFetch, withCurrentBatch, type BatchOption } from '../batch-options'

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const name = await detachmentNameForTitle(id)
  return { title: name ?? 'Detachment' }
}


function ManhoursSkeleton() {
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <Skeleton className="h-64 rounded-xl" />
        <Skeleton className="h-64 rounded-xl" />
      </div>
      <Skeleton className="h-32 rounded-xl" />
    </div>
  )
}

/** Is TODAY DAR-owned at this site? The rule lives only in SQL (dar_owned_dates, service-role
 *  only), so this runs on the admin client AFTER the page's requireAdmin(). A failed read
 *  logs and answers false: a start date on or before today still reads as "in effect" (with
 *  Stop), but a just-stopped / restart state degrades to its plain reading. */
async function readDarOwnedToday(id: string, today: string): Promise<boolean> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const admin = createAdminClient() as any
    const { data, error } = await admin.rpc('dar_owned_dates', { p_detachment_ids: [id], p_from: today, p_to: today })
    if (error) throw error
    return ((data ?? []) as unknown[]).length > 0
  } catch (e) {
    console.error('[detachment page] dar_owned_dates failed — treating today as not DAR-owned', e)
    return false
  }
}

export default async function EditDetachmentPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams?: Promise<{ period?: string; fr_year?: string; created?: string; nudge?: string }>
}) {
  await requireAdmin()
  const { id } = await params
  const sp = (await searchParams) ?? {}
  const supabase = await createClient()

  // Active DAR coverage: revoked_at IS NULL AND covering_until >= today.
  // Filters out already-expired coverage so the UI only lists currently
  // valid delegations.
  const todayISO = getRequestTodayPHT()

  // Fill-rate year defaults to current PHT year; user can switch via the
  // YearTabStrip inside FillRateSection. Three years back is enough scope for
  // a coverage trend without dragging through ancient history. Resolved up
  // here (it reads only searchParams) so the section can be handed the year
  // without waiting on any query.
  const yearNow = Number(getRequestTodayPHT().slice(0, 4))
  const frYear = Number.isFinite(Number(sp.fr_year)) ? Number(sp.fr_year) : yearNow

  // ONE wave for everything that depends on nothing but the route param. This
  // deliberately includes the reads that used to sit in their own later waves
  // (screening row, single-post dominant clients, this store's IDOFs, the DC
  // siblings, the RBAC snapshot) — none of them ever needed the detachment row,
  // so each extra wave was a round trip of pure latency. Only the two genuinely
  // dependent reads stay behind, below.
  const [
    { data: detachment },
    { data: clients, error: clientsError },
    { data: batches },
    pinnedIds,
    { data: supervisorsRaw },
    { data: coverageRaw },
    { data: arrivalSettingRows },
    { data: profileStartRows },
    user,
    detachmentScreening,
    dominantClientIds,
    sitePostsAndIdofs,
    commanderSites,
    access,
    { data: openProposal },
    cityList,
    uniformTypeList,
    { data: darHoursHistoryRaw, error: darHoursHistoryError },
    darOwnedToday,
    { data: subRowsRaw, error: subRowsError },
    mcdoStoreTypeLoaded,
  ] = await Promise.all([
    supabase.from('detachments').select('*').eq('id', id).single(),
    // client_number + client_groups: the Client ID / Group chips under the title (nested embed, not a second read).
    (supabase as any).from('clients').select('id, name, client_email_recipients, client_number, client_groups(id, name)').order('name'),
    supabase.from('payroll_batches').select('id, batch_number').eq('active', true).order('batch_number'),
    getPinnedDetachmentIds(),
    // DAR coverage section: primary supervisors with employee name + status,
    // for the "Primary supervisors" list. Kept as a separate fetch from the
    // existing `assignments` query because the shape needs the joined name
    // + status (assignments above is purely the join-row data).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('detachment_supervisors')
      .select('id, position, employees!employee_id(id, full_name, status, user_id, linked_user_ids)')
      .eq('detachment_id', id),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('dar_supervisor_coverage')
      .select('id, covering_employee_id, covering_from, covering_until, reason, employees!covering_employee_id(full_name, status, user_id, linked_user_ids)')
      .eq('detachment_id', id)
      .is('revoked_at', null)
      .gte('covering_until', todayISO),
    // Global Arrival Sound-off defaults (App Settings) — resolved into
    // placeholders so the per-detachment override inputs show the inherited
    // value when left blank.
    supabase
      .from('app_settings')
      .select('key, value')
      .in('key', [
        ARRIVAL_SETTINGS_KEYS.defaultGraceMinutes,
        ARRIVAL_SETTINGS_KEYS.defaultReminderMinutes,
        ARRIVAL_SETTINGS_KEYS.escalationHours,
        ARRIVAL_SETTINGS_KEYS.defaultEscalationTier1Minutes,
        ARRIVAL_SETTINGS_KEYS.defaultEscalationTier2Minutes,
      ] as never),
    // Per-person Start Date (supervisor_profiles.start_date) for every
    // supervisor/SA — prefills the Start Date column + tenure badge on the
    // Supervisors tab and the DAR-coverage primary-supervisor list.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('supervisor_profiles')
      .select('employee_id, start_date'),
    getAuthUser(),
    getDetachmentScreeningRow(id),
    loadSinglePostDominantClientIds(supabase),
    // Shared read for the per-detachment drift banner's IDOF ledger (below)
    // AND the DAR readiness strip's active-post count (derived below,
    // `sitePostsAndIdofs.live.filter(p => p.is_active).length` — same table +
    // filter as the old head:true count query). Same cached loadSitePostsAndIdofs
    // the mounted IdofMismatchWidget calls via loadIdofMatchState — React's
    // cache() collapses both calls (same detachmentId, same request) into the
    // one pair of queries below, instead of this page reading idof_entries /
    // detachment_posts a second time on top of the widget's own read. Errors
    // degrade to empty/zero exactly as the old two direct reads did (see
    // read.ts:loadSitePostsAndIdofs's own docstring — it returns error
    // messages rather than throwing; this page has never surfaced them for
    // either of these two fields).
    loadSitePostsAndIdofs(id),
    // Only the header's print menu uses this: a read without an answer leaves the several-sites entry out.
    getCommanderSites(id).catch((e: unknown) => {
      console.error('[detachment page] could not read the commander sites', { detachmentId: id, error: e })
      return null
    }),
    getAdminAccess(),
    // Open post proposal for the DAR readiness strip — "open" = submitted AND
    // not a reusable template (template_name IS NULL). maybeSingle() rather
    // than throwing on 0/1+ rows; a read failure resolves data to null, which
    // degrades to hasSubmittedProposal: false rather than breaking the page.
    (supabase as any)
      .from('detachment_post_proposals')
      .select('id')
      .eq('detachment_id', id)
      .eq('status', 'submitted')
      .is('template_name', null)
      .limit(1)
      .maybeSingle(),
    loadOptionListOrEmpty('city'),
    loadOptionListOrEmpty('uniform_type'),
    // Closed DAR-owned-hours periods (admin-read RLS; this page is requireAdmin()). Newest first.
    // A site has a handful of periods at most, so no paging; `id` is the unique tiebreak.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('detachment_dar_hours_history')
      .select('id, owned_from, owned_until')
      .eq('detachment_id', id)
      .order('owned_from', { ascending: false })
      .order('id', { ascending: false }),
    readDarOwnedToday(id, todayISO),
    // The sub-detachments under this one (all statuses): feeds the Sub-detachments panel, and a non-empty list makes it a main
    // detachment, so the form hides the "Part of" picker. A main has a handful of subs, far below the 1,000-row cap.
    supabase.from('detachments').select('id, name, status, city').eq('parent_detachment_id', id).order('name').order('id'),
    // The McDo store type control (shown once the company is McDonald's): a failed read throws, never a wrong default.
    loadPostStoreType(supabase, id),
  ])
  // The company list feeds the client picker and the Client ID / Group chips: on a failed read they hide, never crash.
  if (clientsError) console.error('[detachment page] clients read failed', { detachmentId: id, error: clientsError })
  if (darHoursHistoryError) console.error('[detachment page] dar hours history read failed', darHoursHistoryError)

  if (!detachment) notFound()

  // Derived from the shared sitePostsAndIdofs read above (loadSitePostsAndIdofs)
  // rather than the page's own separate idof_entries / detachment_posts
  // queries — same table + filter as each of the two old reads, so this is a
  // pure rename, not a behavior change. Both degrade to empty/zero on a
  // failed read exactly as before: the old reads never checked their `error`
  // either, and loadSitePostsAndIdofs's `live`/`ledger` are already `[]` on
  // their own read errors (see its docstring in read.ts).
  const detIdofsRaw = sitePostsAndIdofs.ledger
  // Same `.eq('detachment_id', id).eq('is_active', true)` count the old
  // head:true query ran — sitePostsAndIdofs.live is every post row for this
  // detachment (not filtered by is_active or post_type), so filtering here
  // reproduces that exact count.
  const activePostCount = sitePostsAndIdofs.live.filter((p) => p.is_active).length

  // The only two reads that genuinely need the detachment row first: its
  // client's screening criteria, and the display name of whoever last
  // reconciled the duty-window drift. One dependent wave, not two.
  const detachmentClientId = (detachment as { client_id?: string | null }).client_id ?? null
  const reconciledById = (detachment as { drift_reconciled_by?: string | null }).drift_reconciled_by ?? null
  const parentId = (detachment as { parent_detachment_id?: string | null }).parent_detachment_id ?? null
  if (subRowsError) console.error('[detachment page] sub-detachments read failed', { detachmentId: id, error: subRowsError })
  const subRows = (subRowsRaw ?? []) as SubDetachmentRow[]
  const subCount = subRows.length
  const isMainOffice = (detachment as { is_main_office?: boolean | null }).is_main_office === true
  // Sub-detachments tab, card 2: a sub sees its pool-mates; a main or standalone manages its subs; the main office has none.
  const subPanelMode: 'pool' | 'sub' | null = isMainOffice ? null : parentId ? 'sub' : 'pool'
  const detachmentArea = (detachment as { area?: string | null }).area ?? null
  // Staffing per pool through the coverage hub (a sub's OWN counts, display only - no verdict). Pool mode already knows
  // its subs from the first wave, so the read joins the wave below; sub mode needs the pool-mates first (one step after).
  // Both helpers never throw: a failed read becomes an honest note / no link, never a crash and never a fake 0.
  const poolOnDuty = subPanelMode === 'pool' && subRows.length > 0
    ? loadSubOnDuty(supabase, subRows.map((s) => s.id), todayISO)
    : Promise.resolve({ byId: {} as Record<string, SubOnDuty>, failed: false })
  const rosterHrefRead = subPanelMode && shouldResolveRoster({
    mode: subPanelMode, self: detachment as { status?: string | null; end_date?: string | null },
    subs: subRows, subsFailed: !!subRowsError, today: todayISO,
  })
    ? loadPooledRosterHref(supabase, id, todayISO, subPanelMode)
    : Promise.resolve(null)
  // #2420: the active-only batch list hides a deactivated batch the store still sits on, which blocks every save.
  const currentBatchId = batchIdToFetch((batches ?? []) as BatchOption[], (detachment as { batch_id?: string | null }).batch_id)
  const [clientScreeningRaw, reconciledByProfile, parentRow, subCandidates, poolMates, poolOnDutyRes, rosterHref, currentBatchRow] = await Promise.all([
    detachmentClientId ? getClientScreeningCriteria(detachmentClientId) : Promise.resolve(null),
    reconciledById
      ? supabase.from('profiles').select('full_name').eq('id', reconciledById).maybeSingle()
      : Promise.resolve(null),
    // The main detachment's name labels the form's "Part of" picker and the header link; its liveness decides whether
    // the form says "Pooled with" (see poolStandingWithParent).
    parentId
      ? supabase.from('detachments').select(POOL_MEMBER_SELECT).eq('id', parentId).maybeSingle()
      : Promise.resolve(null),
    subPanelMode === 'pool'
      ? loadSubCandidates(supabase, {
        mainId: id, clientId: detachmentClientId, area: detachmentArea,
        main: detachment as unknown as ParentCandidate, today: todayISO,
      })
      : Promise.resolve({ rows: [], failed: false }),
    subPanelMode === 'sub' && parentId
      ? supabase.from('detachments').select('id, name, status, city').eq('parent_detachment_id', parentId).neq('id', id).order('name').order('id')
      : Promise.resolve({ data: [] }),
    poolOnDuty,
    rosterHrefRead,
    currentBatchId
      ? supabase.from('payroll_batches').select('id, batch_number, active').eq('id', currentBatchId).maybeSingle()
      : Promise.resolve(null),
  ])
  if (currentBatchRow?.error) console.error('[detachment page] current batch read failed', { detachmentId: id, error: currentBatchRow.error })
  const poolMateRows = (poolMates?.data ?? []) as SubDetachmentRow[]
  const subOnDuty = subPanelMode === 'sub' && poolMateRows.length > 0
    ? await loadSubOnDuty(supabase, poolMateRows.map((s) => s.id), todayISO)
    : poolOnDutyRes
  const poolMatesError = (poolMates as { error?: unknown } | null)?.error ?? null
  if (poolMatesError) console.error('[detachment page] pool-mates read failed', { detachmentId: id, error: poolMatesError })
  const parentName = (parentRow?.data?.name as string | undefined) ?? null
  // Same liveness rule groupPools uses; an unreadable parent row keeps the default ('pooled') rather than guessing.
  const poolStanding: PoolStanding = parentRow?.data
    ? poolStandingWithParent(detachment as unknown as PoolMemberRow, parentRow.data as PoolMemberRow, todayISO)
    : 'pooled'
  const clientScreening = resolveScreeningCriteria(clientScreeningRaw, detachmentScreening)
  const reconciledByName = (reconciledByProfile?.data?.full_name as string | undefined) ?? null

  const initialPinned = pinnedIds.includes(id)

  // Per-person Start Date map (supervisor_profiles.start_date) for the
  // DAR-coverage primary-supervisor list. The Supervisors tab reads its own copy
  // when it opens — 52 rows org-wide, so that is cheaper than keeping the tab's
  // whole picker payload on this page's critical path.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const startDateByEmp = new Map<string, string | null>(
    ((profileStartRows ?? []) as any[]).map((p) => [p.employee_id as string, (p.start_date as string | null) ?? null]),
  )

  // Shape rows for DarCoverageSection. The PostgREST embed comes back as an
  // object (single FK) so we destructure straight onto the UI shape.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supervisorsForUI = ((supervisorsRaw ?? []) as any[])
    .filter((s) => !isPermanentOutStatus(s.employees?.status))
    .map((s) => ({
      id: s.id,
      employee_id: s.employees?.id ?? '',
      employee_name: s.employees?.full_name ?? '(unknown)',
      position: s.position ?? null,
      status: s.employees?.status ?? null,
      start_date: startDateByEmp.get(s.employees?.id ?? '') ?? null,
    }))
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const coverageForUI = ((coverageRaw ?? []) as any[]).map((c) => ({
    id: c.id,
    covering_employee_id: c.covering_employee_id,
    covering_employee_name: c.employees?.full_name ?? '(unknown)',
    covering_from: c.covering_from,
    covering_until: c.covering_until,
    reason: c.reason,
  }))

  const det = detachment as unknown as Detachment & {
    duty_ds_start: string | null
    duty_ds_end: string | null
    duty_ns_start: string | null
    duty_ns_end: string | null
    is_dar_enabled: boolean | null
    dar_enabled_at: string | null
    dar_owns_hours_from: string | null
    is_arrival_soundoff_enabled: boolean | null
    arrival_grace_minutes: number | null
    arrival_reminder_minutes: number | null
    arrival_escalation_tier1_minutes: number | null
    arrival_escalation_tier2_minutes: number | null
    drift_reconciled_at: string | null
    drift_reconciled_by: string | null
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const readinessPerson = (e: any) => ({
    status: e?.status ?? null,
    user_id: e?.user_id ?? null,
    linked_user_ids: e?.linked_user_ids ?? null,
  })
  const darReadiness = computeDarReadiness({
    activePosts: activePostCount ?? 0,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    supervisors: ((supervisorsRaw ?? []) as any[]).map((r) => readinessPerson(r.employees)),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    coverers: ((coverageRaw ?? []) as any[]).map((r) => readinessPerson(r.employees)),
    hasDutyWindows: det.duty_ds_start != null && det.duty_ns_start != null,
    hasSubmittedProposal: openProposal != null,
  })

  // Duty-window ↔ IDOF drift for THIS store — surface the same "Resolve drift"
  // banner here (where the IDOF is edited) as on the Manpower tabs. Admin-only
  // (the page is already requireAdmin; gate the IDOF-rewrite on Master Lists edit).
  // detIdofsRaw (derived from sitePostsAndIdofs above) + the RBAC snapshot
  // came back in the single wave above.
  const detIdofs = (detIdofsRaw ?? []) as IdofEntry[]
  // Labels the DDO link: generating / voiding a DDO needs Clients edit; a viewer gets "DDO history".
  const canGenerateDdo = canEditSection(access, 'clients')
  // Bare form — this page is requireAdmin()-only, no supervisors/SAs land here.
  // Gates the shift-times editor + pending shift-change approval row below;
  // saveDutyShift / approveShiftChange / rejectShiftChange carry the real
  // requireSectionEdit('master-lists') gate.
  const canEditMasterLists = canEditSection(access, 'master-lists')
  // The resolve-drift banner calls bulkResolveDrift, which gates on
  // requireSectionEdit('master-lists') (the key follows the data it writes), so
  // it follows the master-lists flag, not the Clients one.
  const canResolveDrift = canEditMasterLists
  // The exit-timing panel renders experience/HR-derived data (exit counts,
  // early-AWOL churn) on this clients-gated page — same visibility rule as the
  // map's Experience lens (map/lens-registry.ts: deployment OR human-resources),
  // so a clients-only classification restricted from HR doesn't see it here.
  const canViewExitTiming =
    canViewSection(access, 'deployment') || canViewSection(access, 'human-resources')
  // Drift status is computed for EVERY admin (independent of edit permission) so a
  // read-only admin never sees a false "in sync" on a drifting store. Only the
  // resolve banner (the interactive part) is gated on canResolveDrift.
  const driftWin = expectedShiftWindows(det, detIdofs, { date: todayISO })
  const comparable =
    (driftWin.ds.source === 'explicit' && driftWin.ds.idofHours != null) ||
    (driftWin.ns.source === 'explicit' && driftWin.ns.idofHours != null)
  const anyDrift = driftForShift(driftWin.ds) || driftForShift(driftWin.ns)
  const driftingStores = canResolveDrift && anyDrift
    ? collectDriftingStores([det], new Map([[id, detIdofs]]), { date: todayISO })
    : []
  const driftInSync = comparable && !anyDrift
  const reconciled = reconciledLabels(det.drift_reconciled_at, reconciledByName)

  // Identifies this server render. The Supervisors tab panel loads its own data
  // on first open rather than on every page view, so it needs a signal for "the
  // page was rendered again" — every save in that tab calls revalidatePath, and
  // this is what turns that into a refresh of the panel.
  const renderKey = getRequestNow().toString(36)

  const arrivalGlobals = resolveArrivalDefaults(
    (arrivalSettingRows ?? []) as { key: string; value: string }[],
  )

  // PR 3 Task 24 OOS: surface coverage that expires within 7 days so admins
  // can renew before silent breakage.
  const todayDate = new Date(todayISO)
  const expiringCoverage = coverageForUI
    .map((c) => {
      const expiry = new Date(c.covering_until)
      const days = Math.ceil((expiry.getTime() - todayDate.getTime()) / 86400_000)
      return { id: c.id, covering_name: c.covering_employee_name, covering_until: c.covering_until, days_remaining: days }
    })
    .filter((c) => c.days_remaining >= 0 && c.days_remaining <= 7)

  // Derive client default recipients for the inherit hint in DetachmentForm.
  // detachmentClientId is already computed above; find the matching client from
  // the expanded SELECT (which now includes client_email_recipients).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const matchedClientForForm = (clients ?? []).find((c: { id: string }) => c.id === detachmentClientId) as any
  const clientDefaultRecipients: string[] = matchedClientForForm?.client_email_recipients ?? []
  const formClientName: string = matchedClientForForm?.name ?? ''

  // A clients viewer sees how many job specs the master sheet disagrees on (RLS gives anyone else 0); a failed read just hides the note.
  const sheetDifferenceCount = await countOpenSpecDifferences(supabase, id).catch(() => 0)

  return (
    <div className="p-4 sm:p-6">
      <BreadcrumbName value={id} label={det.name} />
      <div className="flex items-center gap-3 mb-6 flex-wrap">
        <div className="flex w-full min-w-0 flex-col sm:w-auto sm:flex-[1_1_16rem]" data-recent-label={det.name ?? ''}>
          <p className="text-xs uppercase tracking-wide text-gray-500">Edit Detachment</p>
          <h1 className="text-2xl font-bold text-gray-900 break-words" title={det.name ?? undefined}>
            {det.name ?? '(unnamed detachment)'}
          </h1>
          {(() => {
            const client = (clients ?? []).find((c: { id: string }) => c.id === (detachment as { client_id?: string | null })?.client_id) as
              | { id: string; name: string; client_number: number | null; client_groups: { id: string; name: string } | null } | undefined
            if (!client?.name) return null
            return (
              <p className="text-xs text-gray-500 mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1">
                <span>Client: <span className="font-medium text-gray-700">{client.name}</span></span>
                {client.client_number != null && (
                  <Link href={`/dashboard/admin/clients/companies?client=${client.id}`} className={cn(TAP_MD, 'inline-flex items-center rounded border border-gray-200 bg-gray-50 px-1.5 text-[11px] text-gray-700 hover:underline')}>
                    Client ID {client.client_number}
                  </Link>
                )}
                {client.client_groups && (
                  <Link href={`/dashboard/admin/clients/companies?group=${client.client_groups.id}`} className={cn(TAP_MD, 'inline-flex items-center rounded border border-blue-200 bg-blue-50 px-1.5 text-[11px] text-blue-800 hover:underline')}>
                    Group {client.client_groups.name}
                  </Link>
                )}
              </p>
            )
          })()}
          {parentId && (
            <p className="text-xs text-gray-500 mt-0.5">
              Sub of{' '}
              <Link href={`/dashboard/admin/clients/detachments/${parentId}`} className={cn(TAP_MD, 'inline-flex items-center font-medium text-blue-600 hover:underline')}>
                {parentName ?? 'main detachment'}
              </Link>
            </p>
          )}
        </div>
        {(() => {
          const completenessRow: RemediationRow = {
            id: det.id, name: det.name, status: det.status, client_id: det.client_id ?? null,
            client_email_recipients: det.client_email_recipients ?? [],
            contact_number: det.contact_number ?? null, email: det.email ?? null,
            primary_contact: det.primary_contact ?? null, start_date: det.start_date ?? null,
            end_date: det.end_date ?? null, address_1: det.address_1 ?? null,
            latitude: det.latitude ?? null, longitude: det.longitude ?? null,
            hasIdof: (detIdofsRaw ?? []).length > 0, incidentCount: 0,
          }
          return <CompletenessBadge score={completenessScore(completenessRow)} missing={missingFieldItems(completenessRow)} />
        })()}
        {/* The DDO page serves anyone who may view Clients (history + re-print); only generating and voiding need Clients edit. */}
        <Link
          href={`/dashboard/admin/clients/detachments/${id}/ddo`}
          className={cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-sm text-indigo-700 hover:bg-indigo-100')}
        >
          <ClipboardList className="h-4 w-4" />
          {canGenerateDdo ? 'Generate DDO' : 'DDO history'}
        </Link>
        <PrintDocumentsMenu
          detachmentId={id}
          siblingIds={commanderSites?.sites.map((s) => s.id) ?? []}
          dcName={commanderSites && commanderSites.commander.kind !== 'none' ? commanderSites.commander.name : null}
          materialsView={!!access && passesSectionView(access, 'materials')}
        />
        <PinDetachmentButton detachmentId={id} initialPinned={initialPinned} />
      </div>

      {sp.created === '1' && (
        <CreatedGeocodeBanner
          precision={(detachment as { geocode_precision?: string | null })?.geocode_precision ?? null}
          stale={!!(detachment as { geocode_stale?: boolean | null })?.geocode_stale}
          hasCoords={(detachment as { latitude?: number | null })?.latitude != null}
        />
      )}

      {expiringCoverage.length > 0 && (
        <div className="mb-4">
          <CoverageExpiryBanner expiring={expiringCoverage} detachmentId={id} />
        </div>
      )}
      <section aria-labelledby="glance-heading" className="mb-6 rounded-xl border border-gray-200 bg-white p-4">
        <h2 id="glance-heading" className="mb-3 text-sm font-semibold text-gray-900">At a glance</h2>
        {/* One row on a wide screen, stacked on a phone; a group that renders nothing (no guards, nothing to chase) just leaves no gap. */}
        <div className="flex flex-col gap-4 lg:flex-row lg:gap-6 [&>*+*]:border-t [&>*+*]:border-gray-100 [&>*+*]:pt-4 lg:[&>*+*]:border-l lg:[&>*+*]:border-t-0 lg:[&>*+*]:pl-6 lg:[&>*+*]:pt-0">
          <Suspense fallback={<Skeleton className="h-16 w-full rounded-lg lg:flex-[3]" />}>
            <DetachmentHealthCard detachmentId={id} />
          </Suspense>
          <Suspense fallback={<Skeleton className="h-16 w-full rounded-lg lg:flex-[2]" />}>
            <DetachmentCommuteSummaryCard detachmentId={id} />
          </Suspense>
          <Suspense fallback={<Skeleton className="h-16 w-full rounded-lg lg:flex-[2]" />}>
            <Doc201RollupCard detachmentId={id} />
          </Suspense>
        </div>
      </section>

      <DetachmentForm
        sheetDifferenceCount={sheetDifferenceCount}
        action={updateDetachment.bind(null, id)}
        initialWarning={createNudgeText(sp.nudge)}
        clients={clients ?? []}
        canAddClient={canEditSection(access, 'clients')}
        batches={withCurrentBatch((batches ?? []) as BatchOption[], (detachment as { batch_id?: string | null }).batch_id, currentBatchRow?.data as BatchOption | null | undefined)}
        clientDefaultRecipients={clientDefaultRecipients}
        clientName={formClientName}
        singlePostDominantClientIds={dominantClientIds}
        mcdoStoreType={{ ...mcdoStoreTypeLoaded, canClassify: canEditSection(access, 'reports-sa') }}
        cityOptions={cityList.options}
        cityPerms={cityList.perms}
        cityDegraded={cityList.degraded}
        uniformTypeOptions={uniformTypeList.options}
        uniformTypePerms={uniformTypeList.perms}
        uniformTypeDegraded={uniformTypeList.degraded}
        defaultValues={detachment as Detachment}
        subCount={subCount}
        supervisorCount={supervisorsForUI.length}
        parentName={parentName}
        poolStanding={poolStanding}
        subsFailed={!!subRowsError}
        subDetachmentsSlot={
          subPanelMode ? (
            <SubDetachmentsPanel
              key="sub-detachments"
              mainId={id}
              mode={subPanelMode}
              subs={applyOnDuty(subPanelMode === 'pool' ? subRows : poolMateRows, subOnDuty)}
              candidates={subCandidates.rows}
              candidatesFailed={subCandidates.failed}
              subsFailed={subPanelMode === 'pool' ? !!subRowsError : !!poolMatesError}
              canEdit={canEditSection(access, 'clients')}
              mainName={parentName}
              rosterHref={rosterHref}
              renderKey={renderKey}
            />
          ) : null
        }
        userId={user!.id}
        detachmentScreening={detachmentScreening}
        clientScreening={clientScreening}
        supervisorsTabSlot={<SupervisorsTab key="supervisors-tab" detachmentId={id} renderKey={renderKey} canEdit={canEditSection(access, 'clients')} />}
        darChecklistSlot={
          <DarSetupChecklist
            key="dar-checklist"
            detachmentId={id}
            readiness={darReadiness}
            postsUnknown={!!sitePostsAndIdofs.postsError}
            dsStart={det.duty_ds_start}
            dsEnd={det.duty_ds_end}
            nsStart={det.duty_ns_start}
            nsEnd={det.duty_ns_end}
            darEnabled={det.is_dar_enabled ?? false}
            darEnabledAt={det.dar_enabled_at}
            hoursLabel={classifyHoursOwnership({ ownedToday: darOwnedToday, ownsHoursFrom: det.dar_owns_hours_from ?? null, today: todayISO }).label}
          />
        }
        openDarSlot={
          det.is_dar_enabled ? (
            <div key="open-dar" className="flex justify-end">
              <a
                href={`/dashboard/supervisors-portal/daily-reports/${todayISO}/dar?det=${id}`}
                className={cn(TAP_MD, 'inline-flex items-center gap-1.5 text-sm px-3 py-1.5 rounded border border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100')}
                title="Open today's DAR for this detachment"
              >
                <ClipboardList className="h-4 w-4" />
                Open today's DAR
              </a>
            </div>
          ) : null
        }
        darEnrollmentSlot={
          <DarEnrollmentSection
            key="dar-enrollment"
            detachmentId={id}
            initial={det.is_dar_enabled ?? false}
            enabledAt={det.dar_enabled_at}
            ownsHoursFrom={det.dar_owns_hours_from ?? null}
            ownedToday={darOwnedToday}
            ownsHistory={((darHoursHistoryRaw ?? []) as { id: number; owned_from: string; owned_until: string }[]).map((h) => ({ id: h.id, from: h.owned_from, until: h.owned_until }))}
            today={todayISO}
            // A failed posts read would count 0 posts and lock the switch: pass nothing instead.
            readiness={sitePostsAndIdofs.postsError ? null : darReadiness}
          />
        }
        arrivalSoundoffSlot={
          <ArrivalSoundoffSection
            key="arrival-soundoff"
            detachmentId={id}
            initial={det.is_arrival_soundoff_enabled ?? false}
            globallyEnabled={isArrivalSoundoffGloballyEnabled()}
            initialGrace={det.arrival_grace_minutes ?? null}
            initialReminder={det.arrival_reminder_minutes ?? null}
            defaultGrace={arrivalGlobals.graceMinutes}
            defaultReminder={arrivalGlobals.reminderMinutes}
            initialTier1={det.arrival_escalation_tier1_minutes ?? null}
            initialTier2={det.arrival_escalation_tier2_minutes ?? null}
            defaultTier1={arrivalGlobals.tier1Minutes}
            defaultTier2={arrivalGlobals.tier2Minutes}
          />
        }
        darCoverageSlot={
          <DarCoverageSection
            key="dar-coverage"
            detachmentId={id}
            supervisors={supervisorsForUI}
            activeCoverage={coverageForUI}
            today={getRequestTodayPHT()}
          />
        }
        trainingTracksSlot={<AssignedTrainingTracks key="training-tracks" detachmentId={id} />}
        exitTimingSlot={
          canViewExitTiming ? (
            <DetachmentExitTimingPanel
              key="exit-timing"
              detachmentId={id}
              showHrLinks={canViewSection(access, 'human-resources')}
            />
          ) : undefined
        }
        experienceStockSlot={
          canViewExitTiming ? (
            <DetachmentExperienceStockPanel
              key="experience-stock"
              detachmentId={id}
              showHrLinks={canViewSection(access, 'human-resources')}
            />
          ) : undefined
        }
        manhoursSlot={
          <div key="manhours" className="space-y-4">
            {(driftingStores.length > 0 || driftInSync || reconciled) && (
              <div className="space-y-1.5">
                {driftingStores.length > 0 && (
                  <BulkResolveDriftBanner stores={driftingStores} clientLabel={det.name ?? 'this store'} />
                )}
                {driftingStores.length === 0 && driftInSync && (
                  <div className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-700">
                    <span aria-hidden>✓</span> Duty windows match the signed IDOF.
                  </div>
                )}
                {reconciled && (
                  <p className="text-xs text-gray-500 px-1">
                    Duty window ↔ IDOF last reconciled · {reconciled.full} ({reconciled.relative})
                    {reconciled.by ? <> · by <span className="font-medium text-gray-700">{reconciled.by}</span></> : null}
                  </p>
                )}
              </div>
            )}
            <PendingShiftChangesPanel detachmentId={id} canEdit={canEditMasterLists} />
            <ShiftTimesEditor
              detachmentId={id}
              detachmentName={det.name ?? ''}
              dsStart={det.duty_ds_start}
              dsEnd={det.duty_ds_end}
              nsStart={det.duty_ns_start}
              nsEnd={det.duty_ns_end}
              canEdit={canEditMasterLists}
            />
            <DetachmentShiftAuditTimeline detachmentId={id} />
            <Suspense fallback={<ManhoursSkeleton />}>
              <AuthorizedManhoursPanel
                detachmentId={id}
                batchId={(detachment as Detachment).batch_id}
                selectedPeriodId={sp.period}
                canEditAccounting={canEditSection(access, 'clients')}
              />
            </Suspense>

            <Suspense fallback={null}>
              <IdofMismatchWidget detachmentId={id} />
            </Suspense>

            {/* Daily fill-rate heatmap — actual present / authorized GDs
                per IDOF. Lives alongside the manhours panel because both
                surfaces answer "is this detachment adequately covered?"
                Self-suspending: the year-scan behind it must not hold up
                the page shell. */}
            <FillRateSection
              detachmentId={id}
              detachmentName={det.name ?? ''}
              year={frYear}
              yearNow={yearNow}
              period={sp.period}
            />

          </div>
        }
      />
    </div>
  )
}
