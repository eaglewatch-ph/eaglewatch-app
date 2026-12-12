// The daily master sheet check's open differences (job specs / status on the Tools page, headcount / the sheet's own arithmetic on the IDOF
// "Sheet vs IDOF" tab). Reads the SAVED check only (RLS limits it to Clients viewers; the rule is hidden from anyone who cannot open the pages).
import type { AnomalyRule, AnomalyResult } from '../types'
import { canViewSection } from '@/lib/admin-rbac/access'
import { countOpenDifferences, loadLastChecks } from '@/lib/master-sheet/read'

const KEY = 'master-sheet-differences'
const LABEL = 'Master sheet differences'
const TOOLS = '/dashboard/admin/clients/detachments/maintenance/master-sheet?tab=differences'
const IDOF = '/dashboard/admin/clients/idof/sheet-vs-idof'

const EMPTY_OK: AnomalyResult = { key: KEY, label: LABEL, classification: 'operations', count: 0, severity: 'ok', items: [], drillHref: TOOLS }

export const masterSheetDifferencesRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: 'operations',
  alsoVisibleTo: ['deployment'],
  visibleWhen: (access) => canViewSection(access, 'clients'),

  async compute({ supabase }): Promise<AnomalyResult> {
    let counts: { tools: number; idof: number }
    let checks: Awaited<ReturnType<typeof loadLastChecks>>
    try {
      counts = await countOpenDifferences(supabase)
      checks = await loadLastChecks(supabase)
    } catch {
      return { ...EMPTY_OK, unavailable: true }
    }
    const count = counts.tools + counts.idof
    // Nothing open is a clear only after a check has published and the latest one did not fail: before the first check, or while every check fails, the table is empty too.
    if (count === 0) return !checks.lastOk || checks.latest?.check_outcome === 'failed' ? { ...EMPTY_OK, unavailable: true } : EMPTY_OK
    const items: AnomalyResult['items'] = []
    if (counts.tools > 0) items.push({ id: `${KEY}-tools`, name: `${counts.tools} job-spec or status difference${counts.tools === 1 ? '' : 's'} between the master sheet and the app`, subText: 'Open the Master sheet check page.', href: TOOLS, severity: 'warn' })
    if (counts.idof > 0) items.push({ id: `${KEY}-idof`, name: `${counts.idof} headcount difference${counts.idof === 1 ? '' : 's'} between the master sheet and the app`, subText: 'Open Sheet vs IDOF.', href: IDOF, severity: 'warn' })
    // A headcount-only result drills to the IDOF tab.
    return { ...EMPTY_OK, count, severity: 'warn', items, drillHref: counts.tools > 0 ? TOOLS : IDOF }
  },
}
