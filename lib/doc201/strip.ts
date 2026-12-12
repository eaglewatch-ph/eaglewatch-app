// lib/doc201/strip.ts
// Expiring-strip aggregation for the admin Overview: cumulative 7/14/30-day
// windows × doc type over slim (docKey, expiryDate) rows. Pure — the caller
// fetches only rows already bounded to [today, today+30] server-side, so this
// classifies ~400 rows, never the full table.
import { diffDaysPHT } from '@/lib/datetime/pht'
import type { Doc201GridKey } from './expiry'

export const STRIP_WINDOWS = [7, 14, 30] as const
export type StripWindow = (typeof STRIP_WINDOWS)[number]

export interface StripSlimRecord {
  docKey: Doc201GridKey
  expiryDate: string // YYYY-MM-DD
}

export type ExpiringStrip = Record<
  StripWindow,
  { total: number; byType: Partial<Record<Doc201GridKey, number>> }
>

export function buildExpiringStrip(records: StripSlimRecord[], today: string): ExpiringStrip {
  const strip: ExpiringStrip = {
    7: { total: 0, byType: {} },
    14: { total: 0, byType: {} },
    30: { total: 0, byType: {} },
  }
  for (const r of records) {
    const d = diffDaysPHT(today, r.expiryDate) // positive = future
    if (d < 0 || d > 30) continue
    for (const w of STRIP_WINDOWS) {
      if (d <= w) {
        strip[w].total += 1
        strip[w].byType[r.docKey] = (strip[w].byType[r.docKey] ?? 0) + 1
      }
    }
  }
  return strip
}
