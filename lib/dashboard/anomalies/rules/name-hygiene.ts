import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

// Machine reason code (from v_employee_name_hygiene.reasons) -> human label.
export const NAME_HYGIENE_REASON_LABELS: Record<string, string> = {
  bad_suffix: 'Invalid suffix',
  glued_initial: 'Initial stuck to first name',
  double_space: 'Double space',
  all_caps: 'ALL-CAPS name part',
  lowercase_start: 'Lowercase start',
  missing_full_name: 'No display name',
  missing_guard_code: 'No guard code',
}

/** Build the human-readable detail line for a flagged employee. */
export function summarizeReasons(reasons: string[] | null | undefined): string {
  return (reasons ?? []).map((r) => NAME_HYGIENE_REASON_LABELS[r] ?? r).join(' · ')
}

const KEY = 'name-hygiene'
const LABEL = 'Name & profile hygiene'
const DRILL = '/dashboard/admin/anomalies/name-hygiene'
const CLASSIFICATION = 'operations' as const

type HygieneRow = {
  id: string
  full_name: string | null
  guard_code: string | null
  reasons: string[] | null
}

export const nameHygieneRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase }): Promise<AnomalyResult> {
    // fetchAllRows pages past PostgREST's 1000-row cap so the count (card badge
    // + drill subtitle) is accurate AND the drill list / CSV export are complete.
    let rows: HygieneRow[]
    try {
      rows = await fetchAllRows<HygieneRow>(() => (supabase as any)
        .from('v_employee_name_hygiene')
        .select('id, full_name, guard_code, reasons')
        .order('id'))
    } catch {
      return {
        key: KEY,
        label: LABEL,
        classification: CLASSIFICATION,
        count: 0,
        severity: 'ok',
        items: [],
        drillHref: DRILL,
        unavailable: true,
      }
    }

    const items: AnomalyItem[] = rows.map((r) => {
      const detail = summarizeReasons(r.reasons)
      return {
        id: r.id,
        name: r.full_name || '(no name)',
        // Link straight to the edit form so the admin can fix it in one click.
        href: `/dashboard/admin/human-resources/employees/${r.id}/edit`,
        subText: r.guard_code ? `${detail} · ${r.guard_code}` : detail,
        severity: 'warn',
      }
    })

    const count = items.length
    return {
      key: KEY,
      label: LABEL,
      classification: CLASSIFICATION,
      count,
      severity: count > 0 ? 'warn' : 'ok',
      items,
      drillHref: DRILL,
    }
  },
}
