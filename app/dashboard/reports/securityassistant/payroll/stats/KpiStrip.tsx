'use client'
// app/dashboard/reports/securityassistant/payroll/stats/KpiStrip.tsx
// Stat-tile row for the stats dashboard — same tile anatomy as the grid
// page's SummaryStrip so the two surfaces read as one system.

import type { SaPayrollKpis } from '@/lib/sa-payroll/stats'
import { formatMins } from '@/lib/sa-payroll/format'
import { HOURS_UNAVAILABLE_TITLE } from '@/lib/sa-payroll/stats'

function Kpi({ label, value, sub, tone = 'default' }: {
  label: string
  value: string
  sub?: string
  tone?: 'default' | 'red' | 'amber' | 'slate'
}) {
  const tones: Record<string, string> = {
    default: 'bg-white border-gray-200 text-gray-900',
    red:     'bg-red-50 border-red-200 text-red-900',
    amber:   'bg-amber-50 border-amber-200 text-amber-900',
    slate:   'bg-slate-50 border-slate-200 text-slate-900',
  }
  return (
    <div className={`rounded-xl border px-3 py-2.5 ${tones[tone]}`}>
      <div className="text-lg font-bold tabular-nums leading-tight">{value}</div>
      <div className="text-[11px] font-semibold uppercase tracking-wider opacity-70 mt-0.5">{label}</div>
      {sub && <div className="text-[11px] opacity-60 mt-0.5">{sub}</div>}
    </div>
  )
}

/**
 * `unavailable`: no SA's hours could be read — every tile is "—" (the zero roll-up is a placeholder).
 * `excludedCount`: SAs left out of the totals because their hours could not be read.
 */
export default function KpiStrip({ kpis, saCount, streakDays, unavailable = false, excludedCount = 0 }: {
  kpis: SaPayrollKpis; saCount?: number; streakDays?: number; unavailable?: boolean; excludedCount?: number
}) {
  if (unavailable) {
    return (
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
        {['Worked', 'Overtime', 'Idle', 'Day-offs', 'Cover-ups', 'Incomplete', ...(streakDays !== undefined ? ['Duty streak'] : [])].map((label, i) => (
          <Kpi key={label} label={label} value="—" sub={i === 0 ? HOURS_UNAVAILABLE_TITLE : undefined} tone="slate" />
        ))}
      </div>
    )
  }
  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
      <Kpi label="Worked" value={formatMins(kpis.workedMins)}
        sub={saCount !== undefined
          ? (excludedCount > 0 ? `across ${saCount - excludedCount} of ${saCount} SAs` : `across ${saCount} SAs`)
          : undefined} />
      <Kpi label="Overtime" value={formatMins(kpis.otMins)} tone={kpis.otMins > 0 ? 'amber' : 'default'} />
      <Kpi label="Idle" value={`${kpis.idlePct}%`} sub={`${formatMins(kpis.idleMins)} · insight only`} tone="slate" />
      <Kpi label="Day-offs" value={String(kpis.dayOffCount)} />
      <Kpi label="Cover-ups" value={formatMins(kpis.coverupMins)} sub={`${kpis.coverupCount} rendered`} />
      <Kpi label="Incomplete" value={String(kpis.openDutyCount)}
        sub={kpis.openDutyCount > 0 ? 'blocks submission' : undefined}
        tone={kpis.openDutyCount > 0 ? 'red' : 'default'} />
      {streakDays !== undefined && (
        <Kpi label="Duty streak" value={streakDays > 0 ? `${streakDays}d` : '—'} sub="longest run, SA duty only" />
      )}
    </div>
  )
}
