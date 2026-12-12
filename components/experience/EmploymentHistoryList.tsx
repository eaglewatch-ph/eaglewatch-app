// components/experience/EmploymentHistoryList.tsx
// One employment per guard code. Copy says "employment(s)" — never "stint".
// Renders on: training portal card, My Records, supervisor guard profile.
// (The Years of Service card renders its own one-line footnote instead.)
// No exit reasons here by design — HR sees those on the profile timeline.
import type { EmploymentHistory } from '@/lib/experience/employment-history'
import { formatDaysYrMo, spanMonthsLabel } from '@/lib/experience/employment-history'
import { fmtDate } from '@/lib/experience/format'

export function EmploymentHistoryList({
  history, today, heading = 'Employment with Eagle Watch',
}: {
  history: EmploymentHistory
  /** todayPHT() from the server parent — keeps SSR/client renders identical. */
  today: string
  heading?: string
}) {
  const { employments, totalDays, allDated } = history
  return (
    <div className="text-sm">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">{heading}</h3>
      <ul className="mt-1.5 space-y-1">
        {employments.map((e, i) => {
          // Mirrors buildEmploymentHistory's allDated rule: a closed employment
          // (not current) with no end date is not dated either — otherwise this
          // row would fall into the "dated" branch below and fabricate a
          // duration as if the stint ran to today.
          const undated = e.startDate === null || (!e.isCurrent && e.endDate === null)
          return (
            <li key={`${e.guardCode ?? 'code'}-${i}`} className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-mono text-xs text-slate-500">{e.guardCode ?? '—'}</span>
              {undated ? (
                <span className="text-slate-500">dates not yet on file</span>
              ) : (
                <>
                  <span className="text-slate-700 tabular-nums">
                    {fmtDate(e.startDate)} – {e.isCurrent ? 'present' : fmtDate(e.endDate)}
                  </span>
                  <span className="text-slate-500">
                    · {spanMonthsLabel(e.startDate!, e.isCurrent ? today : (e.endDate ?? today))}
                  </span>
                </>
              )}
              {e.isCurrent && (
                <span className="rounded-full bg-green-100 px-2 py-0.5 text-[11px] font-medium text-green-700">Current</span>
              )}
            </li>
          )
        })}
      </ul>
      {allDated && totalDays != null && employments.length > 1 && (
        <p className="mt-1.5 font-medium text-slate-800">
          {formatDaysYrMo(totalDays)} total across {employments.length} employments
        </p>
      )}
      {!allDated && (
        <p className="mt-1.5 text-xs text-slate-500">Ask HR to complete your service record.</p>
      )}
    </div>
  )
}
