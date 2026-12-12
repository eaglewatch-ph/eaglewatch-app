import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import type { Severity } from '../thresholds'
import { loadDayoffDivergences } from '@/lib/soundoff/divergence-load'
import { formatWorkDatePht, type DivergenceKind } from '@/lib/soundoff/divergence'

const KEY = 'dayoff-dtr-conflict'
const LABEL = 'Day-off ↔ DTR conflicts'
const DRILL_HREF = '/dashboard/admin/manhour/dtr-divergence?days=7'

const EMPTY_OK: AnomalyResult = {
  key: KEY,
  label: LABEL,
  classification: 'manhour',
  count: 0,
  severity: 'ok',
  items: [],
  drillHref: DRILL_HREF,
}

const UNAVAILABLE: AnomalyResult = { ...EMPTY_OK, unavailable: true }

const SEVERITY_BY_KIND: Record<DivergenceKind, Severity> = {
  worked_but_dayoff_cell: 'danger',
  dayoff_but_present_cell: 'warn',
}

const SUBTEXT_BY_KIND: Record<DivergenceKind, string> = {
  worked_but_dayoff_cell: 'DTR says day-off but sound-offs show a worked shift',
  dayoff_but_present_cell: 'DTR says present but guard filed a Day-Off',
}

export const dayoffConflictRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: 'manhour',

  async compute({ supabase }): Promise<AnomalyResult> {
    let result: Awaited<ReturnType<typeof loadDayoffDivergences>>
    try {
      result = await loadDayoffDivergences(supabase, { days: 7, lean: true })
    } catch {
      return UNAVAILABLE
    }

    if (result.rows.length === 0) return EMPTY_OK

    const items: AnomalyItem[] = result.rows.map((r) => ({
      id: r.cellId,
      name: r.guardName,
      severity: SEVERITY_BY_KIND[r.kind],
      subText: `${formatWorkDatePht(r.workDate)} · ${SUBTEXT_BY_KIND[r.kind]}`,
      href: DRILL_HREF,
    }))

    // rows.length > 0 here (the empty case early-returned EMPTY_OK above), so a
    // non-danger set is always at least 'warn'.
    const count = items.length
    const severity: Severity = items.some((i) => i.severity === 'danger') ? 'danger' : 'warn'

    return {
      key: KEY,
      label: LABEL,
      classification: 'manhour',
      count,
      severity,
      items,
      drillHref: DRILL_HREF,
    }
  },
}
