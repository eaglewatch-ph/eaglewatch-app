'use client'

// Supervisor scorecards for the period vs target_pct. Worst first; the
// unattributed bucket (buildScorecards' NO_DAR_KEY — no DAR filed, or a DAR
// filed with the supervisory post unmanned) renders last with a distinct
// dashed border.

import { formatCreditedChecks, NO_DAR_KEY, type SupervisorScorecard } from '@/lib/post-inspections/compliance'

export default function Scorecards({ cards, targetPct, supervisorFilter }: {
  cards: SupervisorScorecard[]
  targetPct: number
  supervisorFilter: string | null
}) {
  const visible = supervisorFilter ? cards.filter((c) => c.employeeId === supervisorFilter) : cards
  if (visible.length === 0) return null
  return (
    <section aria-label="Supervisor scorecards" className="space-y-2">
      <h2 className="text-sm font-semibold text-gray-700">Supervisor scorecards</h2>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {visible.map((c) => {
          const noDar = c.employeeId === NO_DAR_KEY
          const onTarget = c.pct !== null && c.pct >= targetPct
          return (
            <div key={c.employeeId}
              className={`rounded-lg border p-4 ${noDar ? 'border-dashed bg-gray-50' : 'bg-white'}`}>
              <div className="flex items-baseline justify-between gap-2">
                <div className="truncate font-medium">{c.name}</div>
                <div className={`text-xl font-semibold tabular-nums ${
                  c.pct === null ? 'text-gray-400' : onTarget ? 'text-emerald-700' : 'text-rose-700'}`}>
                  {c.pct === null ? '—' : `${c.pct}%`}
                </div>
              </div>
              <div className="mt-2 h-1.5 overflow-hidden rounded bg-gray-100">
                <div
                  className={`h-full ${onTarget ? 'bg-emerald-500' : 'bg-rose-400'}`}
                  style={{ width: `${Math.min(100, c.pct ?? 0)}%` }}
                />
              </div>
              <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-500">
                <ChecksLabel card={c} />
                <span>{c.areaDays} area-day{c.areaDays === 1 ? '' : 's'}</span>
                {c.zeroDays > 0 && <span className="text-rose-600">{c.zeroDays} zero-day{c.zeroDays === 1 ? '' : 's'}</span>}
                {!noDar && <span>{onTarget ? 'on' : 'below'} {targetPct}% target</span>}
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}

/** '<credited>/<required> checks', plus a muted '+N extra' when more checks were filed than counted toward the score. */
function ChecksLabel({ card }: { card: SupervisorScorecard }) {
  const { text, extra } = formatCreditedChecks(card.credited, card.required, card.filed)
  return (
    <span>
      {text} checks
      {extra > 0 && (
        <span
          className="ml-1 text-gray-400"
          title="Extra checks beyond the required count do not raise the score."
          aria-label={`plus ${extra} extra checks beyond the required count, which do not raise the score`}
        >
          +{extra} extra
        </span>
      )}
    </span>
  )
}
