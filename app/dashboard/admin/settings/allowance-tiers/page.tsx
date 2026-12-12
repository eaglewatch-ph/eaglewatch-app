// app/dashboard/admin/settings/allowance-tiers/page.tsx
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSettings } from '@/lib/admin-rbac/access'
import TiersEditor from './TiersEditor'
import TierVersionHistory from './TierVersionHistory'
import SupportRatesEditor from './SupportRatesEditor'
import { loadSupportRates } from '@/lib/allowance/support-rates-server'
import type { TierRow } from '@/lib/allowance/types'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { loadFailedText } from '@/lib/ui/failure-text'
import { fetchKeysetRows } from '@/lib/dashboard/fetch-keyset-rows'

export const metadata = { title: 'Allowance Tiers' }


export const dynamic = 'force-dynamic'

// Far above any real schedule history; the helper's cap, not a limit anyone meets.
const MAX_TIER_ROWS = 50_000

export default async function AllowanceTiersSettingsPage() {
  await requireAdmin()
  const access = await getAdminAccess()
  const canEdit = canEditSettings(access)
  const supabase = await createClient()

  const [{ data: rows, error: tiersError }, supportRates] = await Promise.all([
    // Every version's rows: a read capped at 1000 would drop the oldest history. The PK is (version, threshold): paged by KEYSET on
    // that key, because a save landing between two OFFSET pages shifts the rows and repeats one. The helper throws on a failed
    // read; folded back into { data, error } for the alert below.
    fetchKeysetRows<TierRow & Record<string, unknown>>(() => (supabase as any)
      .from('allowance_tiers')
      .select('*'), { sort: { column: 'version', ascending: false }, tiebreak: 'threshold', tiebreakAscending: true, maxRows: MAX_TIER_ROWS })
      .then(({ rows }) => ({ data: rows, error: null }), (error: unknown) => ({ data: null, error })),
    loadSupportRates(),
  ])

  // A failed read must not look like "No active tier version yet": the editor would offer v1 over the live schedule.
  if (tiersError) {
    console.error('[allowance-tiers] could not read the tiers', { error: tiersError })
    return (
      <div className="p-6 max-w-4xl">
        <h1 className="text-xl font-bold text-foreground mb-1">Allowance Tiers</h1>
        <div role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
          {loadFailedText('the allowance tiers')}
        </div>
      </div>
    )
  }

  const allRows = (rows ?? []) as TierRow[]
  const currentVersion = allRows.find((r) => r.effective_to === null)?.version ?? null
  const current = currentVersion === null ? [] : allRows.filter((r) => r.version === currentVersion)
  const past = currentVersion === null ? allRows : allRows.filter((r) => r.version !== currentVersion)

  // Group past by version for the history panel
  const pastByVersion = new Map<number, TierRow[]>()
  for (const r of past) {
    if (!pastByVersion.has(r.version)) pastByVersion.set(r.version, [])
    pastByVersion.get(r.version)!.push(r)
  }
  const pastVersions = Array.from(pastByVersion.entries())
    .map(([version, rows]) => ({
      version,
      effective_from: rows[0]?.effective_from ?? '',
      effective_to: rows[0]?.effective_to ?? '',
      rows: rows.sort((a, b) => a.threshold - b.threshold),
    }))
    .sort((a, b) => b.version - a.version)

  return (
    <div className="p-6 max-w-4xl">
      <h1 className="text-xl font-bold text-gray-900 mb-1">Allowance Tiers</h1>
      <p className="text-sm text-gray-500 mb-6">
        Global tier schedule for Standard allowance. Promotion Orders and the
        Allowance Review report read against the version active on their
        as-of date.
      </p>

      <TiersEditor current={current} currentVersion={currentVersion} canEdit={canEdit} today={getRequestTodayPHT()} />
      <SupportRatesEditor rates={supportRates} canEdit={canEdit} />
      <TierVersionHistory versions={pastVersions} />
    </div>
  )
}
