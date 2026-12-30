// app/dashboard/admin/AdminDashboard.tsx
import { Suspense } from 'react'
import { ChartColumn, ClipboardList, Megaphone, Store, Timer, Users } from 'lucide-react'
import { getAdminUserId } from '@/lib/dashboard/auth'
import { createClient } from '@/lib/supabase/server'
import { getOrCreatePrefs } from '@/lib/dashboard/user-prefs'
import { getActiveAnnouncement } from '@/lib/dashboard/owner-announcements'
import { getInboxItems, getInboxHiddenKinds } from '@/lib/dashboard/actions/inbox'
import { getKpiSparklines } from '@/lib/dashboard/actions/kpi-sparklines'
import { KPI_KEYS } from '@/lib/dashboard/kpi-keys'
import { INSPECTION_LIST_PATH, SOUNDOFF_PATH } from '@/lib/soundoff/soundoff-inspection-routes'
import {
  getCriticalIncidentsSummary,
  type CriticalIncidentSummary,
} from '@/lib/dashboard/actions/critical-incidents'
import { OpsPillsServer } from '@/components/dashboard/OpsPillsServer'
import { CriticalAlertsPillServer } from '@/components/dashboard/CriticalAlertsPillServer'
import { DASHBOARD_SECTIONS, getCardsInSection } from '@/lib/dashboard/card-registry'
import { isSectionVisible, getVisibleCards } from '@/lib/dashboard/visibility-resolver'
import { PageHeader } from '@/components/dashboard/PageHeader'
import { OwnerAnnouncementBar } from '@/components/dashboard/OwnerAnnouncementBar'
import { KpiStrip } from '@/components/dashboard/KpiStrip'
import { CriticalIncidentsPill } from '@/components/dashboard/CriticalIncidentsPill'
import { ActionInboxCard } from '@/components/dashboard/ActionInboxCard'
import { RealtimeOfflinePill } from '@/components/dashboard/RealtimeOfflinePill'
import { DashboardSection } from '@/components/dashboard/DashboardSection'
import { CardLoadingSkeleton } from '@/components/dashboard/CardLoadingSkeleton'
import { CardErrorBoundary } from '@/components/dashboard/CardErrorBoundary'
import LaunchpadShell from '@/components/dashboard/launchpad/LaunchpadShell'
import { ActivityStreamCard } from '@/components/dashboard/activity/ActivityStreamCard'
import { AnomaliesCard } from '@/components/dashboard/anomalies/AnomaliesCard'
import { ExpiryCalendarCard } from '@/components/dashboard/ExpiryCalendarCard'
import { PendingGuardRequestsCard } from '@/components/dashboard/cards/PendingGuardRequestsCard'
import { PendingGuardMovementsCard } from '@/components/dashboard/cards/PendingGuardMovementsCard'
import { DarSubmissionMissingCard } from '@/components/dashboard/cards/DarSubmissionMissingCard'
import { IdofGapsNowCard } from '@/components/dashboard/cards/IdofGapsNowCard'
import { LackingRegularGuardsCard } from '@/components/dashboard/cards/LackingRegularGuardsCard'
import { LackingRelieversCard } from '@/components/dashboard/cards/LackingRelieversCard'
import { SasDoOverdueCard } from '@/components/dashboard/cards/SasDoOverdueCard'
import { SaStoresOverdueCard } from '@/components/dashboard/cards/SaStoresOverdueCard'
import { McdoShiftMixAdminCard } from '@/components/dashboard/cards/McdoShiftMixAdminCard'
import { PsShiftMixAdminCard } from '@/components/dashboard/cards/PsShiftMixAdminCard'
import { DmcCellsPendingCard } from '@/components/dashboard/cards/DmcCellsPendingCard'
import { DmcDeadlinesTodayCard } from '@/components/dashboard/cards/DmcDeadlinesTodayCard'
import { UirsOpenCard } from '@/components/dashboard/cards/UirsOpenCard'
import { DtrConfirmationsPendingCard } from '@/components/dashboard/cards/DtrConfirmationsPendingCard'
import { PayrollBatchesAtCutoffCard } from '@/components/dashboard/cards/PayrollBatchesAtCutoffCard'
import { SalaryReleaseTodayCard } from '@/components/dashboard/cards/SalaryReleaseTodayCard'
import { UniformReleasesPendingCard } from '@/components/dashboard/cards/UniformReleasesPendingCard'
import { Beyond12HourBreachesCard } from '@/components/dashboard/cards/Beyond12HourBreachesCard'
import { Beyond12AwaitingAckCard } from '@/components/dashboard/cards/Beyond12AwaitingAckCard'
import { OverdueNcTagsCard } from '@/components/dashboard/cards/OverdueNcTagsCard'
import { AwolSummaryCard } from '@/components/dashboard/cards/AwolSummaryCard'
import { OutGuardsCard } from '@/components/dashboard/cards/OutGuardsCard'
import { AugmentationExposureCard } from '@/components/dashboard/cards/AugmentationExposureCard'
import { DeploymentStatsCard } from '@/components/dashboard/cards/DeploymentStatsCard'
import { WorkforceDonutCard } from '@/components/dashboard/cards/WorkforceDonutCard'
import { TenureTierCard } from '@/components/dashboard/cards/TenureTierCard'
import { AttritionMixCard } from '@/components/dashboard/cards/AttritionMixCard'
import { HiringFunnelCard } from '@/components/dashboard/cards/HiringFunnelCard'
import { WebsiteSalesFunnelCard } from '@/components/dashboard/cards/WebsiteSalesFunnelCard'
import { WebsiteRecruitmentFunnelCard } from '@/components/dashboard/cards/WebsiteRecruitmentFunnelCard'
import { UniformReleasesCard } from '@/components/dashboard/cards/UniformReleasesCard'
import { DdoComplianceCard } from '@/components/dashboard/cards/DdoComplianceCard'
import { DdoAutomationCard } from '@/components/dashboard/cards/DdoAutomationCard'
import { ManhourTrendCard } from '@/components/dashboard/cards/ManhourTrendCard'
import { IdofCoverageTrendCard } from '@/components/dashboard/cards/IdofCoverageTrendCard'
import { ComplianceScorecardCard } from '@/components/dashboard/cards/ComplianceScorecardCard'
import { DarFlexiblePoolCard } from '@/components/dashboard/cards/DarFlexiblePoolCard'
import { RecertComplianceCard } from '@/components/dashboard/cards/RecertComplianceCard'
import { RtbHotspotsCard } from '@/components/dashboard/cards/RtbHotspotsCard'
import { GuardsMultipleLoginsCard } from '@/components/dashboard/cards/GuardsMultipleLoginsCard'
import MedicalDocsCard from '@/components/dashboard/cards/MedicalDocsCard'
import type { CardKey, SectionKey } from '@/lib/dashboard/types'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { activeRolesOf } from '@/lib/roles'

// Map of card key → component + per-card metadata for the error boundary.
// Section H appends the remaining 16 entries here.
type CardRegistryEntry = {
  Component: () => React.ReactElement | Promise<React.ReactElement>
  title: string
  fallbackHref: string
}

const CARD_COMPONENTS: Partial<Record<CardKey, CardRegistryEntry>> = {
  'pending-guard-requests': {
    Component: PendingGuardRequestsCard,
    title: 'Pending guard requests',
    fallbackHref: '/dashboard/admin/deployment/guard-request',
  },
  'pending-guard-movements': {
    Component: PendingGuardMovementsCard,
    title: 'Pending guard movements',
    fallbackHref: '/dashboard/admin/deployment/guard-movement/records?ack=false',
  },
  'awol-cases': {
    Component: AwolSummaryCard,
    title: 'AWOL cases',
    fallbackHref: '/dashboard/admin/deployment/awol-notices',
  },
  'out-guards-today': {
    Component: OutGuardsCard,
    title: 'Out guards — who\'s out & returns',
    fallbackHref: '/dashboard/admin/deployment/guard-movement/tracker',
  },
  'augmentation-exposure': {
    Component: AugmentationExposureCard,
    title: 'Active temporary augmentations — by client',
    fallbackHref: '/dashboard/admin/clients/idof/augmentation?kind=augmentation',
  },
  'deployment-stats': {
    Component: DeploymentStatsCard,
    title: 'Deployment statistics',
    fallbackHref: '/dashboard/admin/deployment/statistics',
  },
  'dar-submission-missing': {
    Component: DarSubmissionMissingCard,
    title: 'DAR submission missing',
    fallbackHref: '/dashboard/admin/manhour/dar',
  },
  'idof-gaps-now': {
    Component: IdofGapsNowCard,
    title: 'IDOF gaps right now',
    fallbackHref: '/dashboard/admin/deployment/demand',
  },
  'lacking-regular-guards': {
    Component: LackingRegularGuardsCard,
    title: 'Lacking Regular Guards',
    fallbackHref: '/dashboard/admin/deployment/demand?view=regulars',
  },
  'lacking-relievers': {
    Component: LackingRelieversCard,
    title: 'Lacking Relievers',
    fallbackHref: '/dashboard/admin/deployment/demand?view=relievers',
  },
  'sas-do-overdue': {
    Component: SasDoOverdueCard,
    title: 'SAs DO Overdue',
    fallbackHref: SOUNDOFF_PATH,
  },
  'sa-stores-overdue': {
    Component: SaStoresOverdueCard,
    title: 'SA Stores Overdue',
    fallbackHref: INSPECTION_LIST_PATH.mcdo,
  },
  'mcdo-shift-mix': {
    Component: McdoShiftMixAdminCard,
    title: 'McDo shift mix',
    fallbackHref: '/dashboard/reports/securityassistant/mcdonalds/dashboard',
  },
  'ps-shift-mix': {
    Component: PsShiftMixAdminCard,
    title: 'PS shift mix',
    fallbackHref: '/dashboard/reports/securityassistant/planet-sports/dashboard',
  },
  'dmc-cells-pending': {
    Component: DmcCellsPendingCard,
    title: 'DMC cells pending SA confirmation',
    fallbackHref: '/dashboard/reports/securityassistant',
  },
  'dmc-deadlines-today': {
    Component: DmcDeadlinesTodayCard,
    title: 'DMC deadlines today',
    fallbackHref: '/dashboard/reports/securityassistant',
  },
  'uirs-open': {
    Component: UirsOpenCard,
    title: 'UIRs open',
    fallbackHref: '/dashboard/reports/guard/uir',
  },
  'dtr-confirmations-pending': {
    Component: DtrConfirmationsPendingCard,
    title: 'DTR confirmations pending',
    fallbackHref: '/dashboard/admin/audit-log/dtr-confirmations/pending',
  },
  'payroll-batches-at-cutoff': {
    Component: PayrollBatchesAtCutoffCard,
    title: 'Payroll batches at cutoff',
    fallbackHref: '/dashboard/admin/clients/payroll-periods',
  },
  'salary-release-today': {
    Component: SalaryReleaseTodayCard,
    title: 'Salary release today',
    fallbackHref: '/dashboard/admin/clients/payroll-periods',
  },
  'uniform-releases-pending': {
    Component: UniformReleasesPendingCard,
    title: 'Uniform releases pending',
    fallbackHref: '/dashboard/admin/human-resources/employees/list',
  },
  'beyond-12-awaiting-ack': {
    Component: Beyond12AwaitingAckCard,
    title: 'Beyond 12 awaiting acknowledgement',
    fallbackHref: '/dashboard/reports/beyond-12-hours?awaiting=any',
  },
  'beyond-12-hour-breaches': {
    Component: Beyond12HourBreachesCard,
    title: 'Beyond-12-hour breaches',
    fallbackHref: '/dashboard/reports/beyond-12-hours',
  },
  'overdue-nc-tags': {
    Component: OverdueNcTagsCard,
    title: 'Overdue NC tags',
    fallbackHref: '/dashboard/admin/non-conforming-tags?status=open',
  },
  'workforce-status-donut': {
    Component: WorkforceDonutCard,
    title: 'Workforce Status',
    fallbackHref: '/dashboard/admin/human-resources/employees/list',
  },
  'tenure-tiers': {
    Component: TenureTierCard,
    title: 'Tenure Distribution',
    fallbackHref: '/dashboard/admin/health/tenure',
  },
  'attrition-mix': {
    Component: AttritionMixCard,
    title: 'Attrition Mix',
    fallbackHref: '/dashboard/admin/human-resources/employees/list',
  },
  'hiring-funnel': {
    Component: HiringFunnelCard,
    title: 'Hiring Funnel',
    fallbackHref: '/dashboard/admin/human-resources/employees/list',
  },
  'uniform-releases-detail': {
    Component: UniformReleasesCard,
    title: 'Uniform Releases',
    fallbackHref: '/dashboard/admin/human-resources/employees/list',
  },
  'ddo-compliance': {
    Component: DdoComplianceCard,
    title: 'DDO compliance',
    fallbackHref: '/dashboard/admin/materials/duty-detail-order',
  },
  'ddo-automation': {
    Component: DdoAutomationCard,
    title: 'DDO automation',
    fallbackHref: '/dashboard/admin/materials/duty-detail-order',
  },
  'manhour-trend': {
    Component: ManhourTrendCard,
    title: 'Manhour Trend',
    fallbackHref: '/dashboard/admin/manhour',
  },
  'idof-coverage-trend': {
    Component: IdofCoverageTrendCard,
    title: 'IDOF Coverage Trend',
    fallbackHref: '/dashboard/admin/clients/detachments',
  },
  'compliance-scorecard': {
    Component: ComplianceScorecardCard,
    title: 'Compliance Scorecard',
    fallbackHref: '/dashboard/admin/manhour/dar',
  },
  'dar-flexible-pool': {
    Component: DarFlexiblePoolCard,
    title: 'DAR Flexible Pool',
    fallbackHref: '/dashboard/admin/manhour/dar',
  },
  'recert-compliance': {
    Component: RecertComplianceCard,
    title: 'Recert compliance',
    fallbackHref: '/dashboard/admin/training/analytics',
  },
  'rtb-hotspots': {
    Component: RtbHotspotsCard,
    title: 'RTB hotspots',
    fallbackHref: '/dashboard/admin/clients/detachments?view=map&lens=workforce',
  },
  'guards-multiple-logins': {
    Component: GuardsMultipleLoginsCard,
    title: 'Guards with multiple logins',
    fallbackHref: '/dashboard/admin/users?tab=active#multiple-logins',
  },
  'website-sales-funnel': {
    Component: WebsiteSalesFunnelCard,
    title: 'Website Sales Funnel',
    fallbackHref: '/dashboard/admin/website-leads?tab=inquiries',
  },
  'website-recruitment-funnel': {
    Component: WebsiteRecruitmentFunnelCard,
    title: 'Website Recruitment Funnel',
    fallbackHref: '/dashboard/admin/website-leads?tab=applications',
  },
  'medical-docs': {
    Component: MedicalDocsCard,
    title: 'Medical 201 — APE & Chest PA',
    fallbackHref: '/dashboard/admin/deployment/expiring-files',
  },
}

export async function AdminDashboard() {
  const userId = await getAdminUserId()
  const supabase = await createClient()
  // opsPills and criticalAlerts are Suspense-streamed via their own async RSC
  // wrappers (OpsPillsServer / CriticalAlertsPillServer) — they no longer gate
  // TTFB. The remaining 6 fetches still run in parallel before any HTML is sent.
  const [profileResult, prefs, announcement, inboxItems, hiddenKinds, sparks, criticalIncidents] = await Promise.all([
    (supabase as any)
      .from('profiles')
      .select('full_name, roles, status, admin_classifications')
      .eq('id', userId)
      .maybeSingle(),
    getOrCreatePrefs(userId),
    getActiveAnnouncement(),
    getInboxItems(),
    getInboxHiddenKinds(),
    getKpiSparklines().catch((err) => {
      console.error('[dashboard] getKpiSparklines failed:', err)
      return Object.fromEntries(
        KPI_KEYS.map((k) => [k, { latest: null, sparkline: [] }]),
      ) as unknown as Awaited<ReturnType<typeof getKpiSparklines>>
    }),
    getCriticalIncidentsSummary().catch((err) => {
      console.error('[dashboard] getCriticalIncidentsSummary failed:', err)
      // Degrade to green/empty so the pill still renders — failure here
      // shouldn't take down the page.
      return {
        activeCount: 0, awaitingReviewCount: 0, state: 'green',
        href: '/dashboard/reports/securityassistant/critical-incident',
      } as CriticalIncidentSummary
    }),
  ])
  if (!profileResult.data) {
    throw new Error(`Profile row missing for user ${userId} — admin gate passed but row not found`)
  }
  const profile = profileResult.data

  const nowPHT = new Date(Date.now() + 8 * 3600 * 1000)
  const asOfLabel = formatPhtDateTime(nowPHT, 'weekdayMedium', { timeZone: 'UTC' }) + ' PHT'

  const showAnnouncement = !!announcement && announcement.id !== prefs.announcement_dismissed_id

  const lastSeen = prefs.inbox_last_seen_at ? new Date(prefs.inbox_last_seen_at).getTime() : 0
  const newCount = lastSeen
    ? (inboxItems ?? []).filter((i) => new Date(i.created_at).getTime() > lastSeen).length
    : 0
  const newSinceLabel =
    lastSeen && newCount > 0
      ? `${newCount} new since ${new Date(lastSeen).toLocaleTimeString('en-PH', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Manila' })}`
      : null

  // inbox_last_seen_at is updated client-side via useEffect inside
  // ActionInboxCard — Server Component fire-and-forget promises can be dropped
  // before completion under load, so we let the browser own this write.

  // Round float KPIs (percentages + hours) for display; integer KPIs stay raw.
  const idofLatest = sparks.idof_coverage_pct.latest
  const soundoffLatest = sparks.soundoff_compliance_pct_mcdo_ps.latest
  const manhourLatest = sparks.manhour_deviation_wk_hrs.latest

  const kpiTiles = [
    {
      label: 'IDOF coverage today',
      value: idofLatest != null ? Math.round(idofLatest) : '—',
      unit: '%',
      icon: ChartColumn,
      href: '/dashboard/admin/deployment/demand',
      sparkline: sparks.idof_coverage_pct.sparkline,
    },
    {
      label: 'Sound-off fill rate (McDo + PS)',
      value: soundoffLatest != null ? Math.round(soundoffLatest) : '—',
      unit: '%',
      icon: Megaphone,
      href: '/dashboard/reports/guard/soundoff',
      sparkline: sparks.soundoff_compliance_pct_mcdo_ps.sparkline,
    },
    {
      label: 'Open guard requests',
      value: sparks.open_guard_requests_count.latest ?? '—',
      icon: ClipboardList,
      href: '/dashboard/admin/deployment/guard-request',
      sparkline: sparks.open_guard_requests_count.sparkline,
    },
    {
      label: 'McDo SA Stores Overdue',
      value: sparks.sa_stores_overdue_count.latest ?? '—',
      icon: Store,
      href: INSPECTION_LIST_PATH.mcdo,
      sparkline: sparks.sa_stores_overdue_count.sparkline,
    },
    {
      label: 'Manhour deviation (wk)',
      value: manhourLatest != null ? Math.round(manhourLatest) : '—',
      unit: 'hrs',
      icon: Timer,
      href: '/dashboard/admin/manhour/manpower-deviation',
      sparkline: sparks.manhour_deviation_wk_hrs.sparkline,
    },
    {
      label: 'Active workforce',
      value: sparks.active_workforce_count.latest ?? '—',
      icon: Users,
      href: '/dashboard/admin/human-resources/employees/list',
      sparkline: sparks.active_workforce_count.sparkline,
    },
  ]

  const resolverProfile = {
    admin_classifications: profile.admin_classifications ?? [],
    roles: activeRolesOf(profile),
  }

  // Realtime context comes from DashboardRealtimeProvider in the admin
  // layout (lifted there for the Recent Activity drawer badge).
  return (
    <div className={cn(WIDE_PAGE, 'py-4 md:py-6 bg-slate-50 min-h-dvh')}>
      <PageHeader userName={profile.full_name ?? 'Admin'} asOfLabel={asOfLabel} />
      {showAnnouncement && (
        <OwnerAnnouncementBar
          id={announcement!.id}
          message={announcement!.message}
          createdAtLabel={new Date(announcement!.created_at).toLocaleTimeString('en-PH', {
            hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Manila',
          })}
        />
      )}
      <KpiStrip tiles={kpiTiles} />
      <div className="space-y-2 my-4">
        {/* CriticalAlertsPill streams its own data — still in the Tier-1 visual
            slot; only the data source is deferred off the TTFB path. */}
        <Suspense fallback={<CardLoadingSkeleton rows={1} />}>
          <CriticalAlertsPillServer />
        </Suspense>
        <CriticalIncidentsPill summary={criticalIncidents} />
        <ActionInboxCard
          items={inboxItems}
          newSinceLabel={newSinceLabel}
          initialPriorityFilter={prefs.inbox_priority_filter ?? 'all'}
          hiddenKinds={hiddenKinds}
        />
      </div>

      {/* Launchpad — promoted above Tier 2 so owners landing on /dashboard/admin
          see urgency signals (Tier 1B above) first, then the Launchpad for
          fast navigation, and only then drill into the deeper Tier 2 cards.
          Placing it above the fold also makes the Quick Action row reachable
          on small viewports without a long scroll past every classification
          section. The Launchpad client component renders its own collapsible
          section wrapper (mirrors Phase-1 <DashboardSection> styling). Not
          wrapped here because the chevron toggle + persisted collapse state
          need to live inside the client boundary. */}
      <LaunchpadShell />

      {/* Tier 3 — full-width Activity Stream + Anomalies cards */}
      <div className="mt-4 space-y-4">
        <CardErrorBoundary cardKey="activity-stream" title="Activity Stream" fallbackHref="/dashboard/admin/activity">
          <Suspense fallback={<CardLoadingSkeleton rows={3} />}>
            <ActivityStreamCard />
          </Suspense>
        </CardErrorBoundary>
        <CardErrorBoundary cardKey="anomalies" title="Anomalies" fallbackHref="/dashboard/admin">
          <Suspense fallback={<CardLoadingSkeleton rows={3} />}>
            <AnomaliesCard />
          </Suspense>
        </CardErrorBoundary>
      </div>

      {/* Tier 2 — collapsible functional sections */}
      <div className="mt-4">
        {DASHBOARD_SECTIONS.map((section) => {
          if (!isSectionVisible(section, resolverProfile)) return null
          const cardsInSection = getCardsInSection(section.key)
          const visibleCards = getVisibleCards(cardsInSection, resolverProfile)
          if (visibleCards.length === 0) return null

          const sectionState = (prefs.section_state as Partial<Record<SectionKey, string>>)[section.key]
          const defaultCollapsed = sectionState === 'collapsed'
          const summary = (
            <>{visibleCards.length} card{visibleCards.length !== 1 ? 's' : ''}</>
          )

          return (
            <DashboardSection
              key={section.key}
              sectionKey={section.key}
              label={section.label}
              icon={section.icon}
              accentColor={section.accentColor}
              defaultCollapsed={defaultCollapsed}
              summary={summary}
            >
              {visibleCards.map((card) => {
                const entry = CARD_COMPONENTS[card.key]
                if (!entry) {
                  return (
                    <div
                      key={card.key}
                      className="bg-white border border-dashed border-gray-300 rounded-lg p-3 text-xs text-gray-400"
                    >
                      {card.title} — not yet implemented (Section H)
                    </div>
                  )
                }
                const { Component, title, fallbackHref } = entry
                return (
                  <CardErrorBoundary
                    key={card.key}
                    cardKey={card.key}
                    title={title}
                    fallbackHref={fallbackHref}
                  >
                    <Suspense fallback={<CardLoadingSkeleton rows={3} />}>
                      <Component />
                    </Suspense>
                  </CardErrorBoundary>
                )
              })}
            </DashboardSection>
          )
        })}
      </div>

      {/* Tier 5 — 7-day expiry calendar (full-width plain JSX, NOT in the
          card registry — full-width cards there double-render; same pattern
          as Activity Stream / Anomalies above). */}
      <div className="mt-4">
        <CardErrorBoundary
          cardKey="expiry-calendar"
          title="Expiring This Week"
          fallbackHref="/dashboard/admin/deployment/expiring-files"
        >
          <Suspense fallback={<CardLoadingSkeleton rows={2} />}>
            <ExpiryCalendarCard />
          </Suspense>
        </CardErrorBoundary>
      </div>

      {/* Tier 7 — ops health pills + realtime connection status.
          OpsPillsServer streams its own data; the shell renders immediately. */}
      <div className="flex items-center gap-2 flex-wrap">
        <Suspense fallback={<CardLoadingSkeleton rows={1} />}>
          <OpsPillsServer />
        </Suspense>
        <RealtimeOfflinePill />
      </div>
    </div>
  )
}
