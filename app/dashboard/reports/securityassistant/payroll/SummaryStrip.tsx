// app/dashboard/reports/securityassistant/payroll/SummaryStrip.tsx
// KPI strip above the payroll grid. Renders the SAME ledger totals the
// stats dashboard (PR 2) will show — one engine, one set of numbers.

import type { LedgerTotals } from '@/lib/sa-payroll/duty-ledger'
import { formatMins } from '@/lib/sa-payroll/format'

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

export default function SummaryStrip({ totals }: { totals: LedgerTotals }) {
  const idlePct = totals.workedMins > 0 ? Math.round((totals.idleMins / totals.workedMins) * 100) : 0
  return (
    <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2">
      <Kpi
        label="Worked"
        value={formatMins(totals.workedMins)}
        sub={totals.dayOffWorkMins > 0 ? `incl. ${formatMins(totals.dayOffWorkMins)} on day-off` : undefined}
      />
      <Kpi label="Regular" value={formatMins(totals.regularMins)} />
      <Kpi label="Overtime" value={formatMins(totals.otMins)} tone={totals.otMins > 0 ? 'amber' : 'default'} />
      <Kpi label="Active" value={formatMins(totals.activeMins)} />
      <Kpi label="Idle" value={formatMins(totals.idleMins)} sub={`${idlePct}% of worked · insight only`} tone="slate" />
      <Kpi label="Day-offs" value={String(totals.dayOffCount)} />
      <Kpi label="Cover-ups" value={String(totals.coverupCount)} sub={totals.coverupMins > 0 ? formatMins(totals.coverupMins) : undefined} />
      <Kpi
        label="Incomplete"
        value={String(totals.openDutyCount)}
        sub={totals.openDutyCount > 0 ? 'blocks submission' : undefined}
        tone={totals.openDutyCount > 0 ? 'red' : 'default'}
      />
    </div>
  )
}
