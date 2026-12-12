import Link from 'next/link'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { cn } from '@/lib/utils'
import { DOCUMENT_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'

export const metadata = { title: 'Manhour Audit' }


export const dynamic = 'force-dynamic'

// Top-level Manhour Audit overview. Acts as the Launchpad Section Tile
// destination — lists the per-client manhour-deviation surfaces (McDonald's,
// Planet Sports, Supervisor Portal) plus the cross-cutting Biometric
// Reconciliation surface, so admins land somewhere coherent rather than
// being dropped directly into one client. The destination pages enforce
// their own RBAC; this page is gated only by the reports-admin layout +
// requireAdmin() below.

type Surface = {
  key: string
  title: string
  description: string
  href: string
  // Optional badges — primary is the headline count, secondary is supporting
  // context. Both are rendered only when defined and > 0 (primary always
  // renders when defined so "0 pending" still appears as a neutral chip).
  primary?: { count: number; label: string; tone?: 'amber' | 'neutral' }
  secondary?: { count: number; label: string }
}

export default async function ManhourAuditOverviewPage() {
  await requireAdmin()
  const supabase = await createClient()

  // Parallel count fetches — keep this overview snappy. Counts feed the
  // Biometric Reconciliation tile badges (pending violations / batches
  // awaiting publish).
  const [bioViolationsRes, bioBatchesRes] = await Promise.all([
    (supabase as any)
      .from('biometric_violations')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'pending'),
    (supabase as any)
      .from('biometric_import_batches')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'ready'),
  ])

  const bioViolationCount: number = bioViolationsRes?.count ?? 0
  const bioBatchCount: number = bioBatchesRes?.count ?? 0

  const surfaces: Surface[] = [
    {
      key: 'mcdonalds',
      title: "McDonald's Manhour Deviation",
      description:
        "Hour-level investigation for McDonald's stores. Compares contract hours vs. billed/actual hours, with drill-in to per-DAR rows.",
      href: '/dashboard/reports/securityassistant/mcdonalds/manhour-deviation',
    },
    {
      key: 'planet-sports',
      title: 'Planet Sports Manhour Deviation',
      description:
        'Hour-level investigation for Planet Sports stores. Same surface, scoped to PS detachments.',
      href: '/dashboard/reports/securityassistant/planet-sports/manhour-deviation',
    },
    {
      key: 'supervisor',
      title: 'Supervisor Portal Manhour Deviation',
      description:
        "Supervisor-scoped view of manhour deviations across the supervisor's assigned detachments.",
      href: '/dashboard/supervisors-portal/manhour-deviation',
    },
    {
      key: 'biometrics',
      title: 'Biometric Reconciliation',
      description:
        'Cross-section: ingest biometric scan exports, reconcile against DAR, surface pending violations for ack/exempt/escalate. Escalations flow into IAS.',
      href: '/dashboard/admin/manhour/biometrics',
      primary: {
        count: bioViolationCount,
        label: 'pending violations',
        tone: bioViolationCount > 0 ? 'amber' : 'neutral',
      },
      secondary: {
        count: bioBatchCount,
        label: 'batches awaiting publish',
      },
    },
  ]

  return (
    <div className={cn(DOCUMENT_PAGE, 'py-6 space-y-5')}>
      <header>
        <h1 className="text-2xl font-bold text-gray-900">Manhour Audit</h1>
        <p className="text-sm text-gray-500 mt-1 max-w-2xl">
          Hour-level investigation across client groups. Each surface lets you
          drill into deviations between contract hours and actual hours billed.
        </p>
      </header>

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
                <h2 className="text-base font-semibold text-gray-900">{s.title}</h2>
                <p className="mt-1 text-sm text-gray-600">{s.description}</p>
                {(s.primary || s.secondary) && (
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
                    {s.secondary && (
                      <span className="inline-flex items-center rounded-full bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-700 ring-1 ring-gray-200">
                        {s.secondary.count} {s.secondary.label}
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

      <footer className="text-xs text-gray-400 pt-2 border-t border-gray-100">
        Need a cross-client summary? Use{' '}
        <Link
          href="/dashboard/admin/manhour/manpower-deviation"
          className={cn('inline-flex items-center md:inline', TAP_MD, 'text-indigo-600 hover:underline')}
        >
          Manpower Deviation
        </Link>{' '}
        for the deployment-side rollup.
      </footer>
    </div>
  )
}
