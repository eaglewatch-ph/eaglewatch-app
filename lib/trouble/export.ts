// Pure CSV row builder for the Trouble layer's current window (extra b).
// *-export.ts naming keeps it outside the rate-limit-enforcement scan glob
// (consistent with heat-export.ts / workforce-export.ts).

import { TROUBLE_CATEGORIES, CATEGORY_LABELS, type TroubleSite } from './types'

export function troubleCsvRows(sites: TroubleSite[]): string[][] {
  const header = ['Site', ...TROUBLE_CATEGORIES.map((c) => CATEGORY_LABELS[c]), 'Total']
  const rows = sites.map((s) => {
    const total = TROUBLE_CATEGORIES.reduce((sum, c) => sum + (s.byCategory[c] ?? 0), 0)
    return [
      s.name,
      ...TROUBLE_CATEGORIES.map((c) => String(s.byCategory[c] ?? 0)),
      String(total),
    ]
  })
  return [header, ...rows]
}
