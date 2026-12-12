// lib/detachments/idof-kpi-rule.ts - client-safe: the date the IDOF "Deployed" KPI switched to the pooled on-duty rule
// (lib/staffing/on-duty.ts). Past kpi_daily_snapshots rows are final (never recomputed), so the chart mixes two rules across
// this date; the IDOF Coverage Trend card says so. Set this to the PHT date the change reaches production.
import { formatShortDatePHT } from '@/lib/datetime/pht'

export const IDOF_DEPLOYED_RULE_FROM = '2026-10-19'

export function idofDeployedRuleNote(today: string, from: string = IDOF_DEPLOYED_RULE_FROM): string | null {
  if (today < from) return null
  return `From ${formatShortDatePHT(from, { year: true })}, Deployed counts guards and supervisors on duty (SAs only at the main office).`
}
