// app/dashboard/admin/settings/allowance-tiers/page.tsx
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSettings } from '@/lib/admin-rbac/access'
import TiersEditor from './TiersEditor'
import TierVersionHistory from './TierVersionHistory'
import SupportRatesEditor from './SupportRatesEditor'
import { readSupportRates } from '@/lib/allowance/support-rates-server'
import type { TierRow } from '@/lib/allowance/types'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { PageHeading } from '@/components/ui/page-heading'
import { DOCUMENT_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'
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
    readSupportRates(),
  ])

  // A read that did not load must not look like "No tiers yet": the editor would offer v1 over the live schedule.
  if (tiersError) console.error('[allowance-tiers] could not read the tiers', { error: tiersError })

  const today = getRequestTodayPHT()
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
    <div className={cn(DOCUMENT_PAGE, 'py-6 space-y-6')}>
      <PageHeading
        title="Allowance tiers"
        caption="The standard monthly allowance for each number of guards handled. Promotion Orders and the Supervisors allowance tab use the version in use on their date."
      />
      {!canEdit && (
        <p className="text-sm text-muted-foreground">
          You can view these settings. Only Super Admins and Department Managers can change them.
        </p>
      )}

      {tiersError
        ? <LoadFailedAlert what="the allowance tiers" />
        : <TiersEditor current={current} currentVersion={currentVersion} canEdit={canEdit} today={today} />}
      {/* No editor over a read that did not load: its empty boxes would delete the rates on save. */}
      {supportRates === null
        ? <LoadFailedAlert what="the support role rates" />
        : <SupportRatesEditor rates={supportRates} canEdit={canEdit} />}
      {!tiersError && <TierVersionHistory versions={pastVersions} today={today} />}
    </div>
  )
}
