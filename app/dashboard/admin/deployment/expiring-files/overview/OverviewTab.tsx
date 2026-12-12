// app/dashboard/admin/deployment/expiring-files/overview/OverviewTab.tsx
// Async server component — the default "Overview" tab slot. It renders a cheap
// SHELL (scope notice, jump nav, one anchored <section> per panel) as soon as
// the 12-row batch list is in, and streams every panel in under its own
// <Suspense> (see OverviewSections.tsx): the fast panels paint first and the
// slow ones (monthly history ~0.5 s, by-detachment, due-by-month) no longer hold
// the whole tab back. Loaders shared between panels are request-cached
// (cached-loaders.ts), so the split costs no extra queries.
//
// The `<section id>` wrappers are ALWAYS rendered (only the two conditional
// ones are gated on data the shell already has), so the jump-nav links and
// `#anchor` deep links work before any panel's data arrives.
import { Suspense } from 'react'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { OFFSCREEN_CARD_ANCHOR, canSeeOffScreenCard } from '@/lib/doc201/license-offscreen'
import { computeColumnDropHistory } from '@/lib/doc201/column-history'
import { parseRenewalSource } from '@/lib/doc201/renewal-events'
import { parseDoc201FilterView } from '@/lib/doc201/doc-filter-views'
import { getCommittedBatchesCached } from './cached-loaders'
import ColumnDropHistorySection from './ColumnDropHistorySection'
import BatchTrendSection, { toBacklogPoints } from './BatchTrendSection'
import ImportHealthGroup from './ImportHealthGroup'
import { IMPORT_HEALTH_ID } from './import-health-hash'
import OverviewJumpNav, { type JumpNavItem } from './OverviewJumpNav'
import OverviewScopeNotice from './OverviewScopeNotice'
import SectionSkeleton from './SectionSkeleton'
import {
  ByDetachmentSlot, CapacitySlot, DataBehindSlot, DetachmentsTileSlot, DueByMonthSlot, ExpiredTileSlot, ExpiringStripSlot, ExpiringTileSlot, FreshnessSlot,
  HardCopiesSlot, HardCopiesTileSlot, HistorySlot, LicenseOffScreenSlot, MovementSlot, NavDetachmentsCountSlot, NavExpiredCountSlot, RenewedSlot,
  ScopeNoticeSlot, toFreshnessBatches,
} from './OverviewSections'
import { HeadlineTileSkeleton } from './HeadlineTile'
import { parseDueByMonthView, type DueByMonthView } from './due-by-month-view'
import { resolveGuardParam, resolveDetachmentParam } from '../filter-params'
import {
  parseHardCopyPage, parseHardCopyPerPage, parseHardCopySort, parsePastDueSort, parseHardCopyView, parseOutstandingDetachment, parseOutstandingFilter, parseOutstandingSort,
} from './hard-copy-card'
import { parseRenewedCopy, parseRenewedDocView, parseRenewedPerPage, parseRenewedSort } from './renewed-sort'

const RENEWED_WINDOWS = [7, 14, 30] as const
type RenewedWindow = (typeof RENEWED_WINDOWS)[number]

// `sp` carries Task 8's `rw`/`rpage` and the `rsrc` source filter (read here), `rper`/`rsort`
// (page size / column sort), `hist`/`hy` (history view / year) and Task 9's `sel`
// (detachment id for the league-table drill-down), read here too.
export default async function OverviewTab({ sp, scopeLabels }: {
  sp: Record<string, string | undefined>
  /** Names for the active cross-tab filters, resolved once in page.tsx. */
  scopeLabels?: { detachmentLabel: string; guardLabel: string }
}) {
  const today = getRequestTodayPHT()

  const rwParam = Number(sp.rw)
  const renewedWindow: RenewedWindow = (RENEWED_WINDOWS as readonly number[]).includes(rwParam)
    ? (rwParam as RenewedWindow)
    : 14
  const rpageParam = Number(sp.rpage)
  const renewedPage = Number.isInteger(rpageParam) && rpageParam >= 1 ? rpageParam : 1
  // Same allowlists the server action clamps with; the section gets them as its initial state so server HTML and
  // hydration build identical Prev/Next links.
  const renewedSource = parseRenewalSource(sp.rsrc)
  const renewedPerPage = parseRenewedPerPage(sp.rper)
  const renewedSort = parseRenewedSort(sp.rsort)
  const renewedCopy = parseRenewedCopy(sp.rcopy)
  const renewedDoc = parseRenewedDocView(sp.rdoc)
  // "Hard copies outstanding": view / grouping / sort are first-paint values; the island rewrites them shallow after that.
  const hardCopyView = parseHardCopyView(sp.copyview)
  // An old ?copygroup=guard|promiser link starts the Past due date table sorted by that column.
  const hardCopyPastDueSort = parsePastDueSort(sp.copypsort, sp.copygroup)
  const hardCopySort = parseHardCopySort(sp.copysort)
  const outstandingFilter = parseOutstandingFilter(sp.copyfilter)
  const outstandingDetachment = parseOutstandingDetachment(sp.copydet)
  const outstandingSort = parseOutstandingSort(sp.copyosort)
  const hardCopyPage = parseHardCopyPage(sp.copypage)
  const hardCopyPerPage = parseHardCopyPerPage(sp.copyper)
  const sel = sp.sel ?? null
  // Due by month opens on the clinic documents (its own default, unlike the history table's 'all'): ?cal= absent / legacy 'med' -> clinic.
  const calView: DueByMonthView = parseDueByMonthView(sp.cal)
  // `all` is the default here (unlike the calendar's `med`): the history table
  // exists to answer "is the WHOLE backlog moving", so defaulting to a subset
  // would silently change the number every existing reader looks at.
  const histView = parseDoc201FilterView(sp.hist)

  // Cross-tab filters do not scope this tab — say so rather than ignoring them.
  const scopeDetachment = resolveDetachmentParam(sp)
  const scopeGuard = resolveGuardParam(sp)
  const detachmentLabel = scopeLabels?.detachmentLabel ?? ''
  const guardLabel = scopeGuard ? (scopeLabels?.guardLabel ?? '') : ''

  // The only read the shell waits on: a 12-row query that feeds the jump nav.
  // getAdminAccess is React.cache'd (the layout already resolved it): the licence-change card is admin-tier only.
  const [batches, access] = await Promise.all([getCommittedBatchesCached(), getAdminAccess()])
  const showOffScreen = canSeeOffScreenCard(access)

  // Two sections render null under real conditions (no drop history yet /
  // fewer than 2 trend points) — reuse the SAME helpers those sections call
  // so the jump-nav's chip list can never drift from what actually renders.
  const freshnessBatches = toFreshnessBatches(batches)
  const hasColumnDropHistory = computeColumnDropHistory(freshnessBatches).columns.length > 0
  const hasBatchTrend = toBacklogPoints(batches).length >= 2

  // ONE order, shared by the chips and the sections below (the jump nav highlights the FIRST visible chip in this array, so a
  // different JSX order would highlight the wrong one): the follow-up work first (history -> where -> hard copies -> renewed),
  // then what is coming (expiring soon, due by month with the capacity planner inside it), then the supporting detail.
  // The three import-health panels sit behind ONE chip, in a collapsed group at the bottom (a hash naming one of them opens it).
  const navItems: (JumpNavItem | null)[] = [
    // The first two chips carry a live count (expired documents now / detachments with expired), streamed from the SAME cached loaders as the
    // headline tiles so the shell stays fast; a failed read leaves the chip bare.
    { id: 'history', label: 'Monthly history', badge: <Suspense fallback={null}><NavExpiredCountSlot today={today} /></Suspense> },
    { id: 'by-detachment', label: 'By detachment', badge: <Suspense fallback={null}><NavDetachmentsCountSlot today={today} /></Suspense> },
    { id: 'hard-copies', label: 'Hard copies' },
    { id: 'renewed', label: 'Renewed' },
    { id: 'expiring-soon', label: 'Expiring soon' },
    { id: 'due-by-month', label: 'Due by month' },
    { id: 'movement', label: 'Movement' },
    hasBatchTrend ? { id: 'trend', label: 'Backlog trend' } : null,
    { id: IMPORT_HEALTH_ID, label: 'Is the data up to date?' },
  ]
  const jumpItems = navItems.filter((x): x is JumpNavItem => x != null)

  return (
    <div className="space-y-4">
      {/* The notice says whether the monthly history is showing the scoped site,
          which depends on that load succeeding. Scoped: stream it, optimistic
          (the usual case) until the scoped series is known; unscoped it needs no
          data and renders at once. */}
      {scopeDetachment ? (
        <Suspense
          fallback={
            <OverviewScopeNotice
              detachmentId={scopeDetachment}
              detachmentLabel={detachmentLabel}
              guardLabel={guardLabel}
              historyIsScoped
            />
          }
        >
          <ScopeNoticeSlot
            today={today}
            detachmentId={scopeDetachment}
            detachmentLabel={detachmentLabel}
            guardLabel={guardLabel}
          />
        </Suspense>
      ) : (
        <OverviewScopeNotice
          detachmentId={null}
          detachmentLabel={detachmentLabel}
          guardLabel={guardLabel}
        />
      )}
      <OverviewJumpNav items={jumpItems} />

      {/* One amber line when the data is behind, linking into the (collapsed) Import health group.
          Its own Suspense and no fallback: nothing to say is the usual case, so it must not reserve space or hold anything back. */}
      <Suspense fallback={null}>
        <DataBehindSlot today={today} />
      </Suspense>

      {/* The headline row: four figures, each a link to where it is followed up, each its OWN slot under its own <Suspense> so one slow read
          never holds the others. 2x2 on a phone, 4 across from lg. Always company-wide: only Monthly history honours ?detachment=, so when
          that filter is set the row says so rather than leaving it to be assumed. */}
      <div role="group" aria-label="Headline figures">
        {scopeDetachment && <p className="mb-1 text-xs font-medium text-muted-foreground">Company-wide</p>}
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Suspense fallback={<HeadlineTileSkeleton label="Loading expired documents now" />}>
            <ExpiredTileSlot today={today} />
          </Suspense>
          <Suspense fallback={<HeadlineTileSkeleton label="Loading detachments with expired" />}>
            <DetachmentsTileSlot today={today} />
          </Suspense>
          <Suspense fallback={<HeadlineTileSkeleton label="Loading expiring in 30 days" />}>
            <ExpiringTileSlot today={today} />
          </Suspense>
          <Suspense fallback={<HeadlineTileSkeleton label="Loading hard copies owed" />}>
            <HardCopiesTileSlot today={today} />
          </Suspense>
        </div>
      </div>

      {/* Scoped when ?detachment= is set — the one panel on this tab that
          honours the cross-tab filter in place rather than deferring to the
          per-detachment page. The RPC failing while scoped falls back to the
          company-wide series (with the scope dropped) rather than blanking the
          section: the scoped series null both means "not scoped" and "scoped
          call failed", and either way the company-wide table is still true.
          The scope notice reads the same (request-cached) load, so what it
          claims and what renders can't drift.

          The doc-type deep links carry `&detachment=` only — NOT `&guard=`.
          The table is detachment-scoped, so a link that also narrowed to one
          guard would land on a records view whose totals don't match the row
          that was clicked. */}
      <section id="history" className="scroll-mt-16">
        <Suspense fallback={<SectionSkeleton label="Loading monthly history" className="h-72" />}>
          <HistorySlot
            today={today}
            scopeDetachment={scopeDetachment}
            scopeLabel={detachmentLabel}
            view={histView}
            yearParam={sp.hy}
          />
        </Suspense>
      </section>

      {/* Table + drill-down are one client island: selection is client state,
          so opening a detachment fetches ONLY that panel (drill-actions.ts)
          instead of re-running this whole server component. The `?sel=` deep
          link still server-renders here on first load. Right under the monthly
          history: that answers "which way is it moving", this "where is it". */}
      <section id="by-detachment" className="scroll-mt-16">
        <Suspense fallback={<SectionSkeleton label="Loading by detachment" className="h-96" />}>
          <ByDetachmentSlot today={today} sel={sel} />
        </Suspense>
      </section>

      <section id="hard-copies" className="scroll-mt-16">
        <Suspense fallback={<SectionSkeleton label="Loading hard copies outstanding" className="h-72" />}>
          <HardCopiesSlot today={today} view={hardCopyView} pastDueSort={hardCopyPastDueSort} sort={hardCopySort} outFilter={outstandingFilter} outDetachment={outstandingDetachment} outSort={outstandingSort} page={hardCopyPage} perPage={hardCopyPerPage} />
        </Suspense>
      </section>

      <section id="renewed" className="scroll-mt-16">
        <Suspense fallback={<SectionSkeleton label="Loading renewed guards" className="h-[28rem]" />}>
          <RenewedSlot
            windowDays={renewedWindow}
            page={renewedPage}
            source={renewedSource}
            perPage={renewedPerPage}
            sort={renewedSort}
            copy={renewedCopy}
            doc={renewedDoc}
          />
        </Suspense>
      </section>

      <section id="expiring-soon" className="scroll-mt-16">
        <Suspense fallback={<SectionSkeleton label="Loading expiring soon" className="h-40" />}>
          <ExpiringStripSlot today={today} />
        </Suspense>
      </section>

      {/* The clinic capacity planner lives INSIDE this section (it plans the same
          clinic batches the calendar counts): its own collapsed disclosure, and
          its own `#capacity` anchor so existing links still land on it. */}
      <section id="due-by-month" className="scroll-mt-16 space-y-4">
        <Suspense fallback={<SectionSkeleton label="Loading due by month" className="h-80" />}>
          <DueByMonthSlot today={today} initialView={calView} />
        </Suspense>
        <div id="capacity" className="scroll-mt-16">
          <Suspense fallback={<SectionSkeleton label="Loading capacity planner" className="h-40" />}>
            <CapacitySlot today={today} />
          </Suspense>
        </div>
      </section>

      <section id="movement" className="scroll-mt-16">
        <Suspense fallback={<SectionSkeleton label="Loading movement summary" className="h-44" />}>
          <MovementSlot />
        </Suspense>
      </section>

      {hasBatchTrend && (
        <section id="trend" className="scroll-mt-16">
          <BatchTrendSection batches={batches} />
        </section>
      )}

      {/* Import health, last: the "can I trust the numbers above" detail, collapsed. Every inner section is rendered in the
          shell (hidden while collapsed) so `#freshness` etc. exist before any data streams in; the group opens itself for a hash
          that names it or one of them. Each guard below is the SAME predicate its section uses to return null, so an absent
          section, wrapper and anchor all come from one boolean. */}
      <section id={IMPORT_HEALTH_ID} className="scroll-mt-16">
        <ImportHealthGroup
          innerIds={['freshness', ...(hasColumnDropHistory ? ['column-drops'] : []), ...(showOffScreen ? [OFFSCREEN_CARD_ANCHOR] : [])]}
        >
          <section id="freshness" className="scroll-mt-16">
            <Suspense fallback={<SectionSkeleton label="Loading freshness" className="h-28" />}>
              <FreshnessSlot today={today} />
            </Suspense>
          </section>

          {/* Directly under the freshness panel it elaborates on: that says which columns are
              behind now, this says whether that is a habit. */}
          {hasColumnDropHistory && (
            <section id="column-drops" className="scroll-mt-16">
              <ColumnDropHistorySection batches={freshnessBatches} today={today} />
            </section>
          )}

          {showOffScreen && (
            <section id={OFFSCREEN_CARD_ANCHOR} className="scroll-mt-16">
              <Suspense fallback={<SectionSkeleton label="Loading licence changes made without the 201 screens" className="h-72" />}>
                <LicenseOffScreenSlot today={today} />
              </Suspense>
            </section>
          )}
        </ImportHealthGroup>
      </section>
    </div>
  )
}
