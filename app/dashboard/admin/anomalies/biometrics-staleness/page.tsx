// app/dashboard/admin/anomalies/biometrics-staleness/page.tsx
// Drill-down list: sites tagged `timekeeping_mode = 'biometrics'` whose scans
// have stopped arriving. These guards have no attendance source at all — the
// site files no sound-offs (that is what the biometrics tag means) and its scan
// feed has gone quiet, so nothing downstream (DTR, manhour audit, Crosscheck)
// can be computed for them.
//
// Sites that have NEVER scanned are deliberately absent: biometrics is retained
// but pre-rollout, so "no scans yet" is the expected state, not an anomaly.
// See lib/dashboard/anomalies/rules/biometrics-staleness.ts for the full scope
// note, and never-filed-attendance for the phone_soundoff half of the pair.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { THRESHOLDS } from '@/lib/dashboard/anomalies/thresholds'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { biometricsStalenessRule } from '@/lib/dashboard/anomalies/rules/biometrics-staleness'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Biometrics Scans Stopped' }

export const dynamic = 'force-dynamic'

export default async function Page({
  searchParams,
}: {
  searchParams?: Promise<{ page?: string; per_page?: string }>
}) {
  try {
    await requireAdmin()
  } catch {
    redirect('/dashboard/overview')
  }

  // The banner's remedy link points at the Biometrics upload page, which now
  // bounces anyone without manhour edit rights (importBiometricExport is gated
  // on requireSectionEdit('manhour')). Keep the sentence, drop the link, so a
  // read-only admin isn't sent to a redirect.
  const canUploadBiometrics = canEditSection(await getAdminAccess(), 'manhour')

  const sp = await searchParams
  const page = Math.max(1, parseInt(sp?.page ?? '1', 10) || 1)
  const perPage = Math.max(1, parseInt(sp?.per_page ?? '25', 10) || 25)

  const supabase = await createClient()
  const today = getRequestTodayPHT()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = await biometricsStalenessRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={
        result.subtitle
          ?? `${result.count} biometrics site${result.count === 1 ? '' : 's'} with no recent scans`
      }
      items={result.items}
      filename={`biometrics-scans-stopped-${today}.csv`}
      page={page}
      perPage={perPage}
      banner={
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          These sites take attendance from biometric scans, and no scan has
          arrived for {THRESHOLDS.biometricScanStaleDays}+ days
          ({THRESHOLDS.biometricScanDarkDays}+ = flagged red). Either the vendor
          CSV for the last cutoff has not been uploaded — do that on{' '}
          {canUploadBiometrics ? (
            // tap-ok: inline prose link mid-sentence in the banner paragraph
            <a href="/dashboard/admin/manhour/biometrics/upload" className="font-medium underline">
              Biometrics → Upload CSV
            </a>
          ) : (
            <span className="font-medium">Biometrics → Upload CSV</span>
          )}{' '}
          — or the device stopped reporting, which the row detail says. Click a
          name to open the detachment if the site should be filing sound-offs
          instead. Sites that have never scanned are excluded: biometrics is
          retained but pre-rollout.
        </div>
      }
    />
  )
}
