// Flags that no detachment is marked as the Eaglewatch main office. Pooled staffing (docs/superpowers/specs/
// 2026-10-09-sub-detachments-design.md D3) counts a Security Assistant as on duty only at the main office, so with
// none marked, SAs count nowhere. A unique partial index allows at most one, so this is a presence test: 0 or 1.

import type { AnomalyRule, AnomalyResult } from '../types'

const KEY = 'no-main-office'
const LABEL = 'No Eaglewatch main office set'
const CLASSIFICATION = 'operations' as const
// Where an admin fixes it: open the office's detachment and tick "Eaglewatch main office". The list is an existing page.
const DRILL = '/dashboard/admin/clients/detachments'

const EMPTY_OK: AnomalyResult = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,
  count: 0,
  severity: 'ok',
  items: [],
  drillHref: DRILL,
}
const UNAVAILABLE: AnomalyResult = { ...EMPTY_OK, unavailable: true }

export const noMainOfficeRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase }): Promise<AnomalyResult> {
    let found: unknown[] | null
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data, error } = await (supabase as any).from('detachments').select('id').eq('is_main_office', true).limit(1)
      if (error) return UNAVAILABLE
      found = data ?? null
    } catch {
      // A rejected read means "could not check", never "clear" and never a false alarm.
      return UNAVAILABLE
    }
    if (found && found.length > 0) return EMPTY_OK

    return {
      ...EMPTY_OK,
      count: 1,
      severity: 'warn',
      items: [{
        id: KEY,
        name: 'Mark the Eaglewatch main office',
        subText: 'Until one detachment is marked as the main office, SAs are not counted as on duty anywhere.',
        href: DRILL,
        severity: 'warn',
      }],
      subtitle: 'SAs count nowhere',
    }
  },
}
