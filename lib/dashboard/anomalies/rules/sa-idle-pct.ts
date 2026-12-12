// lib/dashboard/anomalies/rules/sa-idle-pct.ts
// SAs whose idle share of worked time in the CURRENT SA period is at/above
// the sa_payroll_idle_anomaly_pct setting (default 60; 0 = off). Insight-only
// (idle never reduces pay) → severity warn. Drills into the stats page.

import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import type { LedgerSummary } from '@/lib/sa-payroll/duty-ledger'
import { loadSaPayrollLedgersForPeriodChecked } from '@/lib/sa-payroll/ledger-batch'
import { getSaPayrollLedgerSettings, getIdleAnomalyPct } from '@/lib/sa-payroll/settings'
import { readCurrentSaPeriod } from '@/lib/sa-payroll/periods'
import { readSaRoster } from '@/lib/sa-payroll/roster'
import { formatMins } from '@/lib/sa-payroll/format'

const KEY = 'sa-idle-pct'
const LABEL = 'SA idle time'
const STATS_HREF = '/dashboard/reports/securityassistant/payroll/stats'

const EMPTY_OK: AnomalyResult = {
  key: KEY, label: LABEL, classification: 'manhour',
  count: 0, severity: 'ok', items: [], drillHref: STATS_HREF,
}

/** Pure: per-SA ledgers → SAs at/over the idle threshold, worst first. 0 = off. */
export function idleOffenders(
  ledgers: Map<string, LedgerSummary>,
  thresholdPct: number,
): Array<{ saId: string; idlePct: number; workedMins: number }> {
  if (thresholdPct <= 0) return []
  const out: Array<{ saId: string; idlePct: number; workedMins: number }> = []
  for (const [saId, s] of ledgers) {
    if (s.duties.length === 0 || s.totals.workedMins <= 0) continue
    const idlePct = Math.round((s.totals.idleMins / s.totals.workedMins) * 100)
    if (idlePct >= thresholdPct) out.push({ saId, idlePct, workedMins: s.totals.workedMins })
  }
  return out.sort((a, b) => b.idlePct - a.idlePct)
}

export const saIdlePctRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: 'manhour',

  async compute({ supabase, today }): Promise<AnomalyResult> {
    try {
      const threshold = await getIdleAnomalyPct(supabase)
      if (threshold <= 0) return EMPTY_OK
      // Strict reads: a failed period/roster read is "unknown", never a green "clear".
      const cur = await readCurrentSaPeriod(supabase, today)
      if (!cur.ok) return { ...EMPTY_OK, unavailable: true }
      const period = cur.period
      if (!period) return EMPTY_OK
      const rosterRead = await readSaRoster(supabase)
      if (!rosterRead.ok) return { ...EMPTY_OK, unavailable: true }
      const roster = rosterRead.roster
      if (roster.length === 0) return EMPTY_OK
      const nameById = new Map(roster.map((s) => [s.id, s.full_name]))

      const settings = await getSaPayrollLedgerSettings(supabase)
      const { ledgers, incompleteSaIds, settingsFallback } = await loadSaPayrollLedgersForPeriodChecked(supabase, {
        saIds: roster.map((s) => s.id),
        periodStart: period.start_date,
        periodEnd: period.end_date,
        settings,
      })
      // A fallback settings read computes idle from defaults for EVERYONE: the check did not really run — never a clear.
      if (settingsFallback) return { ...EMPTY_OK, unavailable: true }
      // A failed source read leaves that SA's ledger short of rows (idle share wrong, often 0 rows = "no duties"): drop
      // those SAs from the offender scan and name them. Only when NO SA could be read is the whole check unavailable.
      const incomplete = new Set(incompleteSaIds)
      const readable = new Map([...ledgers].filter(([saId]) => !incomplete.has(saId)))
      if (incomplete.size > 0 && roster.every((s) => incomplete.has(s.id))) return { ...EMPTY_OK, unavailable: true }

      const offenders = idleOffenders(readable, threshold)
      const items: AnomalyItem[] = offenders.map((o) => ({
        id: o.saId,
        name: nameById.get(o.saId) ?? '(unknown SA)',
        subText: `${o.idlePct}% idle of ${formatMins(o.workedMins)} worked in ${period.period_code} (threshold ${threshold}%)`,
        href: `${STATS_HREF}?period=${period.id}&sa=${o.saId}`,
        severity: 'warn',
      }))

      if (incomplete.size > 0) {
        // Partial: the readable offenders are real; the list is incomplete and 0 is not a clear. Names go in the
        // subtitle (admin-visible); they are never logged.
        // Capped at 3 names + "+N more" so a wide outage does not blow up the subtitle.
        const unreadable = roster.filter((s) => incomplete.has(s.id)).map((s) => s.full_name)
        const names = unreadable.slice(0, 3).join(', ') + (unreadable.length > 3 ? ` +${unreadable.length - 3} more` : '')
        return {
          ...EMPTY_OK,
          count: items.length,
          severity: items.length > 0 ? 'warn' : 'ok',
          items,
          partial: true,
          drillHref: `${STATS_HREF}?period=${period.id}`,
          subtitle: `partial — couldn't check: ${names}`,
          subtitleTone: 'danger',
        }
      }

      return {
        ...EMPTY_OK,
        count: items.length,
        severity: items.length > 0 ? 'warn' : 'ok',
        items,
        drillHref: `${STATS_HREF}?period=${period.id}`,
        subtitle: items.length > 0 ? `idle ≥ ${threshold}% of worked time — insight only, never reduces pay` : undefined,
        subtitleTone: 'info',
      }
    } catch {
      return { ...EMPTY_OK, unavailable: true }
    }
  },
}
