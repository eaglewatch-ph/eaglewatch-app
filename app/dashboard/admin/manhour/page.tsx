import Link from 'next/link'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createAdminClient } from '@/lib/supabase/admin'
import { buildComplianceOverview } from '@/lib/manhour/compliance-overview'
import { halfMonthLabel, halfMonthKey, combinedSeries } from '@/lib/manhour/crosscheck-trend'
import { snapHalfMonthRange } from '@/lib/dmc-period'
import { ManhourKpiStrip } from '@/components/admin/manhour/ManhourKpiStrip'
import { ManhourMiniTrend } from '@/components/admin/manhour/ManhourMiniTrend'
import { ManhourNeedsAttention } from '@/components/admin/manhour/ManhourNeedsAttention'
import { TrendSparkline } from '@/components/dashboard/TrendSparkline'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Manhour Overview' }


export const dynamic = 'force-dynamic'

// Manhour section landing page — compliance dashboard + nav cards.
// Single server fetch; plain data passed to client components.

type Surface = {
  key: string
  title: string
  description: string
  href: string
  primary?: { count: number; label: string; tone?: 'amber' | 'neutral' }
  /** Optional per-half-month sparkline (oldest → newest) under the badge. */
  trend?: { points: number[]; label: string }
}

const MONTH_ABBREV = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function formatTodayLabel(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number)
  return `${MONTH_ABBREV[m - 1]} ${d}, ${y}`
}

export default async function ManhourLandingPage() {
  // Before any read: this page reads with full rights, and the folder layout may not run again on a client navigation.
  await requireAdminSection('manhour')
  const admin = createAdminClient()

  // PHT "today" — used for DAR today count, single-post recon, trend window
  const todayIso = getRequestTodayPHT()

  // ── Compliance overview (single parallel fetch) ──────────────────────────
  const overview = await buildComplianceOverview(admin, todayIso)

  // Labels for KPI sublabels
  const { from: hmFrom } = snapHalfMonthRange(todayIso)
  const currentHalfMonthLabel = halfMonthLabel(halfMonthKey(hmFrom))
  const todayLabel = formatTodayLabel(todayIso)

  // ── Nav surface cards ────────────────────────────────────────────────────
  // Reuse counts already fetched inside buildComplianceOverview where possible
  const { kpis } = overview
  // All-detachment violation count per half-month — same series the trend
  // chart above draws, summed, so the card and the chart can never disagree.
  const biometricTrend = combinedSeries(overview.trendSeries, overview.trendBuckets, false)
    .points.map((p) => p.count)
  const surfaces: Surface[] = [
    {
      key: 'biometrics',
      title: 'Biometrics Audit',
      description:
        'Ingest biometric scan exports, reconcile against DAR, and surface pending violations for acknowledgement, exemption, or IAS escalation. The Trends tab shows who is improving vs regressing.',
      href: '/dashboard/admin/manhour/biometrics',
      primary: {
        count: kpis.biometricPending,
        label: 'pending violations',
        tone: kpis.biometricPending > 0 ? 'amber' : 'neutral',
      },
      trend: { points: biometricTrend, label: `violations per half-month, last ${biometricTrend.length}` },
    },
    {
      key: 'dar',
      title: 'DAR Dashboard',
      description:
        'Daily Activity Report status across enrolled detachments — submission, signing, and coverage compliance. The signed DAR is the source of truth Crosscheck reconciles against.',
      href: '/dashboard/admin/manhour/dar',
      primary: { count: kpis.darEnrolledTotal, label: 'DAR-enrolled detachments', tone: 'neutral' },
    },
    {
      key: 'manpower-deviation',
      title: 'Manpower Deviation',
      description:
        'Hour-level deviation analysis across client groups. Compare contract hours vs. actual hours billed and drill into per-DAR rows.',
      href: '/dashboard/admin/manhour/manpower-deviation',
      ...(kpis.manpowerPending !== null
        ? {
            primary: {
              count: kpis.manpowerPending,
              label: 'pending this period',
              tone: kpis.manpowerPending > 0 ? ('amber' as const) : ('neutral' as const),
            },
          }
        : {}),
    },
    {
      key: 'dmc',
      title: 'DMC',
      description:
        'Detachment Manhour Chart generation, signing, and archive. DMC submission drives the payroll schedule.',
      href: '/dashboard/admin/manhour/dmc',
    },
    {
      key: 'archive',
      title: 'Document Archive',
      description:
        'Store-only archive of historical and external DMC & DAR files (scanned PDFs, emailed Excels). Upload, tag, and look them up by detachment, type, or period.',
      href: '/dashboard/admin/manhour/archive',
    },
    {
      key: 'single-post-recon',
      title: 'Single-Post Reconciliation',
      description:
        'Sound-off vs DTR billing-integrity flags for single-post detachments.',
      href: '/dashboard/admin/manhour/single-post-recon',
      primary: {
        count: kpis.singlePostFlaggedPosts,
        label: `flagged posts · ${currentHalfMonthLabel}`,
        tone: kpis.singlePostFlaggedPosts > 0 ? 'amber' : 'neutral',
      },
    },
    {
      key: 'settings',
      title: 'Manhour Settings',
      description:
        'Configure the Crosscheck supervisor-response SLA and other manhour parameters.',
      href: '/dashboard/admin/manhour/settings',
    },
  ]

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      <header>
        <h1 className="text-2xl font-bold text-gray-900">Manhour</h1>
        <p className="text-sm text-gray-500 mt-1 max-w-2xl">
          Compliance dashboard — biometric audit, single-post integrity, DAR submission, and manpower deviations.
        </p>
      </header>

      {/* ── KPI strip ──────────────────────────────────────────────────────── */}
      <ManhourKpiStrip
        kpis={kpis}
        halfMonthLabel={currentHalfMonthLabel}
        todayLabel={todayLabel}
      />

      {/* ── Trend + needs-attention row ────────────────────────────────────── */}
      <div className="grid grid-cols-1 lg:grid-cols-5 gap-4">
        {/* Trend chart — takes up 3/5 on wide screens */}
        <div className="lg:col-span-3">
          <ManhourMiniTrend
            series={overview.trendSeries}
            buckets={overview.trendBuckets}
          />
        </div>
        {/* Needs attention — stacked in its own 2/5 column */}
        <div className="lg:col-span-2 flex flex-col gap-4">
          <ManhourNeedsAttention
            topFlaggedPosts={overview.topFlaggedPosts}
            regressingDetachments={overview.regressingDetachments}
          />
        </div>
      </div>

      {/* ── Section nav cards ──────────────────────────────────────────────── */}
      <section>
        <h2 className="text-base font-semibold text-gray-700 mb-3">Sections</h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {surfaces.map((s) => (
            <Link
              key={s.key}
              href={s.href}
              className={cn(
                'block rounded-lg border border-gray-200 bg-white p-4 transition hover:border-indigo-400 hover:shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500',
                TAP_MD,
              )}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="text-base font-semibold text-gray-900">{s.title}</h3>
                  <p className="mt-1 text-sm text-gray-600">{s.description}</p>
                  {(s.primary || s.trend) && (
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      {s.primary && (
                      <span
                        className={
                          'inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ' +
                          (s.primary.tone === 'amber'
                            ? 'bg-amber-100 text-amber-800 ring-1 ring-amber-200'
                            : 'bg-gray-100 text-gray-700 ring-1 ring-gray-200')
                        }
                      >
                        {s.primary.count} {s.primary.label}
                      </span>
                      )}
                      {s.trend && s.trend.points.some((n) => n > 0) && (
                        <span className="inline-flex items-center gap-1.5 text-xs text-gray-500">
                          <span aria-hidden>
                            <TrendSparkline points={s.trend.points} width={80} height={18} color="text-indigo-500" />
                          </span>
                          {s.trend.label}
                        </span>
                      )}
                    </div>
                  )}
                </div>
                <span className="text-gray-400" aria-hidden>
                  →
                </span>
              </div>
            </Link>
          ))}
        </div>
      </section>
    </div>
  )
}
