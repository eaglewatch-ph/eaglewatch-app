// lib/ci-stats/export-ai-rates.ts
//
// Per-SA AI rates in the CI statistics JSON export (3d-2). The export's `current.by_sa` rows gain three keys,
// `ai_checked`, `ai_proposed`, `ai_accepted` (raw counts; null for an SA with no checked report), fetched through
// getCiSaCorrectionRates over the export's OWN range. That action carries the gates (CI review switch, staff only,
// reports-sa / reports-admin VIEW, scope), so a denied viewer and "no data" both come back empty and the keys are
// omitted ENTIRELY (never blank, never null columns that would tell a denied viewer anything). Never makes a model call.
import 'server-only'
import { getCiSaCorrectionRates } from '@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions'
import { ratesRangeFor } from '@/lib/ai-grammar/rates-range'
import type { BySaRow } from '@/lib/ci-stats/types'

export type BySaRowWithAi = BySaRow & { ai_checked: number | null; ai_proposed: number | null; ai_accepted: number | null }

export async function attachSaAiRates<T extends { by_sa: BySaRow[] }>(result: T, range: { from: string; to: string }): Promise<T> {
  const plan = ratesRangeFor(range.from, range.to)
  if (plan.kind !== 'ok') return result
  const res = await getCiSaCorrectionRates(plan.range)
  if (!('ok' in res) || !res.ok || res.data.length === 0) return result
  const bySa = new Map(res.data.map((r) => [r.saId, r]))
  const by_sa: BySaRowWithAi[] = result.by_sa.map((row) => {
    const r = row.sa_id ? bySa.get(row.sa_id) : undefined
    return { ...row, ai_checked: r ? r.checked : null, ai_proposed: r ? r.proposed : null, ai_accepted: r ? r.accepted : null }
  })
  return { ...result, by_sa }
}
