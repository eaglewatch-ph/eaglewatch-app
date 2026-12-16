// app/dashboard/admin/deployment/expiring-files/overview/OverviewSections.tsx
//
// One async server component per streamed Overview section. OverviewTab renders
// the cheap shell (scope notice, jump nav, the `<section id>` wrappers) and wraps
// each of these in <Suspense>, so the fast panels paint first and the slow ones
// (monthly history, by-detachment) stream in without holding the rest back.
//
// Every slot loads its OWN data and degrades exactly as the single-component
// version did: a loader that returned null renders that section's quiet note,
// never a blank page. Loaders several slots share go through ./cached-loaders
// (request-scoped), so splitting costs no extra queries. Props are primitives
// from the URL — plain data, nothing that cannot cross an RSC boundary.
import { cache } from 'react'
import { createAdminClient } from '@/lib/supabase/admin'
import { phtDateOf } from '@/lib/datetime/pht'
import { computeDoc201Freshness, unrecordedColumns } from '@/lib/doc201/freshness'
import { countUnfinishedImports, dataBehindLine } from '@/lib/doc201/freshness-labels'
import { isExplicitExpiredHistoryYear, parseExpiredHistoryYear } from '@/lib/doc201/expired-history'
import type { Doc201RenewalSource } from '@/lib/doc201/renewal-events'
import { loadClinicEpisodes } from '@/lib/doc201/clinic-planner-server'
import { loadMeasuredClinicFlow } from '@/lib/doc201/measured-flow-server'
import { loadDoc201Targets } from '@/lib/doc201/backlog-target-server'
import { loadDetachmentTarget, loadDetachmentTargets } from '@/lib/doc201/detachment-targets-server'
import { createClient } from '@/lib/supabase/server'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { loadUnfinishedDoc201Imports } from '../import/unfinished'
import { loadOffScreenLicenseChanges, loadMovementSummary, loadRenewedPage, loadRenewedSourceCounts, loadDetachmentDocRows } from './queries'
import {
  getCommittedBatchesCached, getCommittedBatchesResultCached, getEventTypeMapCached, getTypeIdByKeyCached, getTypeMapCached,
  loadChainSaGroupsCached, loadDueByMonthCached, loadExpiredHistoryCached, loadExpiringStripCached, loadRankedByDetachmentCached,
} from './cached-loaders'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import SectionCard from './SectionCard'
import HeadlineTile from './HeadlineTile'
import { detachmentsTile, expiredTile, expiringTile, hardCopiesTile, navCount } from './headline-tiles'
import NavCountBadge from './NavCountBadge'
import type { RenewedCopyFilter, RenewedSort } from './renewed-sort'
import type { Doc201FilterView } from '@/lib/doc201/doc-filter-views'
import FreshnessNote from './FreshnessNote'
import DataBehindBanner from './DataBehindBanner'
import MovementSummarySection from './MovementSummarySection'
import RenewedSection from './RenewedSection'
import HardCopiesSection from './HardCopiesSection'
import LicenseOffScreenSection from './LicenseOffScreenSection'
import { canSeeOffScreenCard } from '@/lib/doc201/license-offscreen'
import { canSeePromiseDelivery, loadHardCopyList, loadHardCopyOverview, loadOutstandingHardCopies } from './hard-copy-queries'
import type { PastDueSort, HardCopySort, HardCopyView, OutstandingFilter, OutstandingSort } from './hard-copy-card'
import ExpiringStripSection from './ExpiringStripSection'
import DueByMonthSection from './DueByMonthSection'
import { loadOverviewNoDateCount } from './no-date-count'
import type { DueByMonthView } from './due-by-month-view'
import CapacityPlannerPanel from './CapacityPlannerPanel'
import ExpiredHistorySection from './ExpiredHistorySection'
import OverviewScopeNotice from './OverviewScopeNotice'
import RankedDrill from './RankedDrill'
import type { RankedTargets } from './RankedSection'
import type { ExpiredHistoryView } from './ExpiredHistoryTable'

/** Freshness is PER DOCUMENT TYPE, not one date: an export that drops an
 *  optional column writes nothing for that type, so its dates stay as of the
 *  last file that carried it. Shaped once from the batches list (no query) and
 *  shared by the shell (drop history, jump chips) and the freshness slot. */
export function toFreshnessBatches(
  batches: Awaited<ReturnType<typeof getCommittedBatchesCached>>,
) {
  return batches.map((b) => ({
    importDate: phtDateOf(b.importedAt),
    fileDate: b.fileDate,
    absentColumns: b.stats?.absentOptionalColumns ?? null,
    unrecordedColumns: unrecordedColumns(b.stats),
  }))
}

/** Shared by the freshness note and the data-is-behind banner (no arguments, so one read per request). */
const loadUnfinishedImportsCached = cache(() => loadUnfinishedDoc201Imports(createAdminClient()))

/** Shared by the Hard copies card and its headline tile (primitive argument, so one read per request): ONE overview RPC returns the card's roll-up
 *  AND the tile's past-due figure (the Past due date list's own row count), from one run of the projection (#2064). Never throws; a failed read is
 *  { card: null, pastDue: null }. */
const loadHardCopyOverviewCached = cache((today: string) => loadHardCopyOverview(today))

/** Shared by Monthly history and the Expired headline tile (no arguments: one app_settings read per request; never throws). */
const loadDoc201TargetsCached = cache(() => loadDoc201Targets())

// ---------------------------------------------------------------------------------------------------------------- headline tiles
// Four tiles, each its OWN slot under its own <Suspense> in OverviewTab, so one slow read never holds the others. Each reads through the same
// request-cached loader as the section it summarises (one RPC per request) and degrades alone: a failed or thrown read is `null`, which the
// tile model turns into the fixed word "unavailable" — never 0. The reads are the sections' own caller-scoped ones, so a tile shows nothing the
// section below it would not.

/** Tile a: expired documents now (company-wide history, current month) + the backlog target when one is set. */
async function loadExpiredTileModel(today: string, withGuardCount = true) {
  let history: Awaited<ReturnType<typeof loadExpiredHistoryCached>> = null
  try {
    history = await loadExpiredHistoryCached(today, null)
  } catch (e) {
    console.error('[doc201] ExpiredTileSlot', { error: e })
  }
  // The guard count rides on the By detachment read tile b already makes (request-cached: no extra query). A failure only drops the count.
  // The jump-chip badge shows only the document total, so it skips this read (withGuardCount false) rather than wait on it.
  let ranked: Awaited<ReturnType<typeof loadRankedByDetachmentCached>> | null = null
  if (withGuardCount) {
    try {
      ranked = await loadRankedByDetachmentCached(today)
    } catch (e) {
      console.error('[doc201] ExpiredTileSlot guards', { error: e })
    }
  }
  const targets = await loadDoc201TargetsCached()
  return expiredTile(history, targets.backlog, ranked)
}

async function loadDetachmentsTileModel(today: string) {
  let ranked: Awaited<ReturnType<typeof loadRankedByDetachmentCached>> | null = null
  try {
    ranked = await loadRankedByDetachmentCached(today)
  } catch (e) {
    console.error('[doc201] DetachmentsTileSlot', { error: e })
  }
  return detachmentsTile(ranked)
}

export async function ExpiredTileSlot({ today }: { today: string }) {
  return <HeadlineTile tile={await loadExpiredTileModel(today)} />
}

/** Tile b: detachments with expired documents + the worst one + the all-detachments pack. */
export async function DetachmentsTileSlot({ today }: { today: string }) {
  return <HeadlineTile tile={await loadDetachmentsTileModel(today)} />
}

/** The live count on the "Monthly history" jump chip: tile a's own figure, from the same cached loaders (no extra read). Absent (null) when the
 *  read failed — never "0". The nav itself renders in the shell before any data; this streams in under its own Suspense. */
export async function NavExpiredCountSlot({ today }: { today: string }) {
  return <NavCountBadge count={navCount(await loadExpiredTileModel(today, false))} />
}

/** The live count on the "By detachment" jump chip: tile b's figure (detachments with expired). */
export async function NavDetachmentsCountSlot({ today }: { today: string }) {
  return <NavCountBadge count={navCount(await loadDetachmentsTileModel(today))} />
}

/** Tile c: documents expiring within 30 days (the Expiring soon strip's own object). */
export async function ExpiringTileSlot({ today }: { today: string }) {
  let strip: Awaited<ReturnType<typeof loadExpiringStripCached>> | null = null
  try {
    strip = await loadExpiringStripCached(today)
  } catch (e) {
    console.error('[doc201] ExpiringTileSlot', { error: e })
  }
  return <HeadlineTile tile={expiringTile(strip)} />
}

/** Tile d: hard copies owed + how many are past their due date. Both figures come from the SAME request-cached overview read as the Hard copies card
 *  (one RPC, one run of the projection); the past-due figure is the count of the list the tile opens (its own filter, both lanes). The read cannot
 *  throw: when it fails both parts are null and the tile says "unavailable" for them, never 0. */
export async function HardCopiesTileSlot({ today }: { today: string }) {
  const { card, pastDue } = await loadHardCopyOverviewCached(today)
  return <HeadlineTile tile={hardCopiesTile(card, pastDue)} />
}

export async function FreshnessSlot({ today }: { today: string }) {
  const [batches, typeIdByKey, access, unfinishedImports] = await Promise.all([
    getCommittedBatchesCached(),
    getTypeIdByKeyCached(),
    getAdminAccess(),
    // Imports that stopped halfway — surfaced next to the freshness line.
    loadUnfinishedImportsCached(),
  ])
  return (
    <FreshnessNote
      freshness={computeDoc201Freshness(toFreshnessBatches(batches))}
      today={today}
      typeIdByKey={typeIdByKey}
      newestStats={batches[0]?.stats ?? null}
      // 'saving' is a commit running right now — nothing to act on, so it is not
      // counted. An absent state means 'stopped'.
      unfinished={countUnfinishedImports(unfinishedImports)}
      canEdit={canEditSection(access, 'deployment')}
    />
  )
}

/** One amber line under the jump nav when the data is behind (a column behind the newest list, a stale newest import, an import that
 *  stopped). Uses the freshness note's own state logic (lib/doc201/freshness-labels). A failed read shows NOTHING alarming and never says
 *  "fresh": the line is simply absent, and the freshness panel in Import health still tells the full story. */
export async function DataBehindSlot({ today }: { today: string }) {
  try {
    const [batches, unfinishedImports] = await Promise.all([getCommittedBatchesCached(), loadUnfinishedImportsCached()])
    const line = dataBehindLine({
      freshness: computeDoc201Freshness(toFreshnessBatches(batches)),
      today,
      unfinished: countUnfinishedImports(unfinishedImports),
    })
    return line ? <DataBehindBanner text={line} /> : null
  } catch (e) {
    console.error('[doc201] DataBehindSlot', { error: e })
    return null
  }
}

export async function MovementSlot() {
  // A failed read takes down only this panel: say so, with Retry, never the whole Overview tab (and never an "appears once two imports exist" empty state).
  const failed = (
    <SectionCard title="Movement Summary">
      <LoadFailedAlert what="the movement summary" />
    </SectionCard>
  )
  let movement: Awaited<ReturnType<typeof loadMovementSummary>>
  try {
    // getCommittedBatches answers [] on a failed read; the flag tells that apart from "fewer than two imports yet".
    const { batches, failed: batchesFailed } = await getCommittedBatchesResultCached()
    if (batchesFailed) return failed
    movement = await loadMovementSummary(batches)
  } catch (e) {
    console.error('[doc201] MovementSlot', { error: e })
    return failed
  }
  return (
    <MovementSummarySection
      data={movement}
      pdfHref="/dashboard/admin/deployment/expiring-files/movement-summary/pdf"
    />
  )
}

export async function RenewedSlot({ windowDays, page, source, perPage, sort, copy = null, doc = 'all' }: {
  windowDays: 7 | 14 | 30
  page: number
  source: Doc201RenewalSource | null
  perPage: number
  sort: RenewedSort
  copy?: RenewedCopyFilter | null
  /** Document chip the page was asked for (?rdoc); 'all' = every document. */
  doc?: Doc201FilterView
}) {
  const eventTypeMap = await getEventTypeMapCached()
  // The chips' per-source breakdown is one extra read; null on failure (the section then shows no breakdown).
  const [renewed, renewedCounts] = await Promise.all([
    loadRenewedPage({ windowDays, page, perPage, sort, typeMapArg: eventTypeMap, source, copy, docView: doc }),
    doc === 'all' ? loadRenewedSourceCounts(windowDays) : loadRenewedSourceCounts(windowDays, { docView: doc, typeMapArg: eventTypeMap }),
  ])
  return (
    <RenewedSection
      rows={renewed.rows}
      total={renewed.total}
      counts={renewedCounts}
      windowDays={windowDays}
      page={renewed.page}
      source={source}
      perPage={perPage}
      sort={sort}
      copy={copy}
      doc={doc}
      copyUnavailable={renewed.copyUnavailable === true}
      loadFailed={renewed.failed === true}
    />
  )
}

/** "Hard copies outstanding": the per-detachment counts always; the Overdue promises / With supervisors list only when that view is the one asked for. */
export async function HardCopiesSlot({ today, view, pastDueSort, sort, outFilter, outDetachment, outSort, page, perPage }: {
  today: string
  view: HardCopyView
  pastDueSort: PastDueSort
  sort: HardCopySort
  /** The Outstanding hard copies view: which card column, which detachment (null = all) and its sort. */
  outFilter: OutstandingFilter
  outDetachment: string | null
  outSort: OutstandingSort
  /** Client-only paging (`?copypage=` / `?copyper=`), first paint only. */
  page: number
  perPage: number
}) {
  const access = await getAdminAccess()
  const showDelivery = canSeePromiseDelivery(access)
  const [detachments, list, outstanding, chain] = await Promise.all([
    loadHardCopyOverviewCached(today).then((o) => o.card),
    view === 'detachments' || view === 'outstanding' ? Promise.resolve(null) : loadHardCopyList(view, today, showDelivery),
    view === 'outstanding' ? loadOutstandingHardCopies(outFilter, outDetachment, today) : Promise.resolve(null),
    // Chain stores group one row per SA in the By detachment view. Loaded whatever the first-paint view is: the island can switch to it in place.
    loadChainSaGroupsCached(),
  ])
  return (
    <HardCopiesSection
      detachments={detachments}
      saGroups={chain.groups}
      saGroupsError={chain.error}
      view={view}
      pastDueSort={pastDueSort}
      sort={sort}
      page={page}
      perPage={perPage}
      lists={{ overdue: view === 'overdue' ? list : null, supervisors: view === 'supervisors' ? list : null }}
      outstanding={{ filter: outFilter, detachmentId: outDetachment, sort: outSort, rows: outstanding }}
      showDelivery={showDelivery}
    />
  )
}

/** Admin tier only; OverviewTab gates the section wrapper and its jump chip with the same predicate. */
export async function LicenseOffScreenSlot({ today }: { today: string }) {
  if (!canSeeOffScreenCard(await getAdminAccess())) return null
  return <LicenseOffScreenSection data={await loadOffScreenLicenseChanges(today)} today={today} />
}

export async function ExpiringStripSlot({ today }: { today: string }) {
  try {
    const [strip, typeIdByKey] = await Promise.all([loadExpiringStripCached(today), getTypeIdByKeyCached()])
    return <ExpiringStripSection strip={strip} typeIdByKey={typeIdByKey} />
  } catch (e) {
    console.error('[doc201] ExpiringStripSlot', { error: e })
    return (
      <SectionCard title="Expiring soon">
        <LoadFailedAlert what="the expiring-soon figures" />
      </SectionCard>
    )
  }
}

export async function DueByMonthSlot({ today, initialView }: { today: string; initialView: DueByMonthView }) {
  // The "N guards with no licence date" figure beside the calendar: read beside it, only for a caller the Licences tab admits (isAdmin AND the
  // Deployment section; the admin client is never created otherwise), fail-soft: null = no link, the calendar still renders.
  const [dueByMonth, typeIdByKey, noDateCount] = await Promise.all([loadDueByMonthCached(today), getTypeIdByKeyCached(), loadOverviewNoDateCount(today)])
  return <DueByMonthSection data={dueByMonth} initialView={initialView} typeIdByKey={typeIdByKey} today={today} noDateCount={noDateCount} />
}

export async function CapacitySlot({ today }: { today: string }) {
  const supabase = await createClient()
  const [episodes, clinicFlow] = await Promise.all([
    // The clinic backlog and monthly cohorts as guard episodes over APE + Chest PA; null when the read failed.
    loadClinicEpisodes(supabase, today),
    // Measured clinic inflow/clearance for the capacity planner (§3e item 12).
    loadMeasuredClinicFlow(supabase, today),
  ])
  if (!episodes) {
    return (
      <SectionCard title="Clinic capacity planner" tone="muted">
        <p className="mt-1 text-sm text-muted-foreground">The capacity planner is unavailable right now.</p>
      </SectionCard>
    )
  }
  return (
    <CapacityPlannerPanel
      backlog={episodes.backlog}
      monthlyCohorts={episodes.cohorts}
      startDate={today}
      flow={clinicFlow}
    />
  )
}

/** Scope notice that depends on whether the SCOPED history actually loaded.
 *  Only used when ?detachment= is set (otherwise the shell renders the notice directly). */
export async function ScopeNoticeSlot({ today, detachmentId, detachmentLabel, guardLabel }: {
  today: string
  detachmentId: string
  detachmentLabel: string
  guardLabel: string
}) {
  const scopedHistory = await loadExpiredHistoryCached(today, detachmentId)
  return (
    <OverviewScopeNotice
      detachmentId={detachmentId}
      detachmentLabel={detachmentLabel}
      guardLabel={guardLabel}
      historyIsScoped={!!scopedHistory}
    />
  )
}

export async function HistorySlot({
  today, scopeDetachment, scopeLabel, view, yearParam,
}: {
  today: string
  scopeDetachment: string | null
  scopeLabel: string
  view: ExpiredHistoryView
  /** Raw `?hy=`; parsed against the loaded months (an unknown year falls back to the default). */
  yearParam: string | undefined
}) {
  // When scoped the section needs BOTH series — the site's and the company's —
  // measured the same way on the same day, so the comparison row is a
  // like-for-like share. Unscoped, the second call is skipped entirely.
  const [expiredHistory, scopedHistory, strip, typeIdByKey, targets, scopedTarget, access] = await Promise.all([
    loadExpiredHistoryCached(today, null),
    scopeDetachment ? loadExpiredHistoryCached(today, scopeDetachment) : Promise.resolve(null),
    // The ≤30-day figures beside the history: a failed strip read leaves them out (null, never zeros) instead of failing this panel.
    // The Expiring soon panel and its tile show their own failed states.
    loadExpiringStripCached(today).catch((e) => {
      console.error('[doc201] HistorySlot', { error: e })
      return null
    }),
    getTypeIdByKeyCached(),
    loadDoc201TargetsCached(),
    // Only when scoped — the per-detachment target is what lights up the
    // Target row on a scoped table (§3e item 2).
    scopeDetachment ? loadDetachmentTarget(scopeDetachment) : Promise.resolve(null),
    getAdminAccess(),
  ])
  // `scopedHistory` null both means "not scoped" and "scoped call failed"; either
  // way the company-wide table is still true, so the section falls back to it.
  const shown = scopedHistory ?? expiredHistory
  return (
    <ExpiredHistorySection
      data={shown}
      today={today}
      typeIdByKey={typeIdByKey}
      view={view}
      initialYear={shown ? parseExpiredHistoryYear(yearParam, shown, today) : undefined}
      initialYearExplicit={isExplicitExpiredHistoryYear(yearParam, shown)}
      scope={scopedHistory && scopeDetachment ? { detachmentId: scopeDetachment, detachmentName: scopeLabel || 'this detachment' } : null}
      companyTotals={scopedHistory ? (expiredHistory?.totals ?? null) : null}
      target={targets.backlog}
      expiringTarget={targets.expiring}
      expiringByType={strip ? strip[30].byType : null}
      scopedTarget={scopedHistory ? scopedTarget : null}
      canEditTarget={canEditSection(access, 'deployment') && !!access?.isAdmin}
      canEdit={canEditSection(access, 'deployment') && !!access?.isAdmin}
      recordsHref={scopedHistory && scopeDetachment ? `?detachment=${encodeURIComponent(scopeDetachment)}` : ''}
      showByDetachmentLink
    />
  )
}

export async function ByDetachmentSlot({ today, sel }: { today: string; sel: string | null }) {
  const [typeMap, typeIdByKey] = await Promise.all([getTypeMapCached(), getTypeIdByKeyCached()])
  const [ranked, drill, detachmentTargets, access, chain] = await Promise.all([
    loadRankedByDetachmentCached(today),
    sel ? loadDetachmentDocRows(sel, today, typeMap) : Promise.resolve(null),
    loadDetachmentTargets(),
    getAdminAccess(),
    // Chain stores (clients with gapless_store_groups) group one row per SA; the map is plain data, a failed load keeps the flat list.
    loadChainSaGroupsCached(),
  ])
  // A Map cannot be a client-component prop, and the league table only needs
  // the two fields — flatten to plain data at the boundary.
  const rankedTargets: RankedTargets = Object.fromEntries(
    [...detachmentTargets].map(([id, t]) => [id, { value: t.value, month: t.month }]),
  )
  return (
    <RankedDrill
      rows={ranked.ok ? ranked.rows : []}
      unavailable={!ranked.ok}
      saGroups={chain.groups}
      saGroupsError={chain.error}
      initialSelectedId={sel}
      // Every in-scope guard at the site is a row, so the first one names a site that has no expired document left (not ranked).
      initialSelectedName={drill?.rows[0]?.guard.detachmentName ?? null}
      initialRows={drill?.unavailable ? null : drill?.expired ?? null}
      initialUnavailable={drill?.unavailable === true}
      typeIdByKey={typeIdByKey}
      targets={rankedTargets}
      // The targets page's own edit permission (targets/page.tsx): only then does a "—" cell offer "Set".
      canEditTargets={canEditSection(access, 'deployment') && !!access?.isAdmin}
    />
  )
}
