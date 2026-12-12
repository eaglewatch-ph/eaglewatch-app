'use client'

// Areas × days grid. Sticky first column, ScrollHintRow horizontal scroll,
// band-toned cell buttons (spec thresholds), over-filing as raw counts,
// not-started cells muted (—), shift-in-progress cells neutral with the live count (clickable, uncounted), unattributed marker (*). Cell click → submissions drawer.
//
// Adaptation: components/ui/ScrollHintRow.tsx exports a NAMED `ScrollHintRow`
// (not default) and wraps ALL its children in one scrolling div — so the
// legend paragraph is kept OUTSIDE it (matches DtrPivotTable.tsx, which only
// wraps the <table> and puts its legend in a sibling element).

import { ScrollHintRow } from '@/components/ui/ScrollHintRow'
import {
  cellAttributionLabel, cellPct, complianceBand, formatCellCount, NO_DAR_KEY,
  type ComplianceBand, type MatrixRow,
} from '@/lib/post-inspections/compliance'
import { cellState, type DueClock } from '@/lib/post-inspections/coverage'

const BAND_CLASS: Record<ComplianceBand, string> = {
  green: 'bg-emerald-100 text-emerald-900 hover:bg-emerald-200',
  amber: 'bg-amber-100 text-amber-900 hover:bg-amber-200',
  red:   'bg-rose-100 text-rose-900 hover:bg-rose-200',
  zero:  'bg-gray-800 text-white hover:bg-gray-700',
  na:    'bg-gray-50 text-gray-400',
}

// Shift started but not ended: live count, no band, excluded from every total.
const IN_PROGRESS_CLASS = 'border border-dashed border-gray-400 bg-gray-100 text-gray-700 hover:bg-gray-200'

// Same order as the PDF legend (PostInspectionsReportPdf.tsx) — keep in sync.
const LEGEND: { swatch: string; label: string }[] = [
  { swatch: 'bg-gray-800', label: '0 filed' },
  { swatch: 'bg-rose-100', label: '1–59%' },
  { swatch: 'bg-amber-100', label: '60–84%' },
  { swatch: 'bg-emerald-100', label: '≥85%' },
]

export default function ComplianceMatrix({ rows, today, clock, supervisorFilter, onCellClick }: {
  rows: MatrixRow[]
  today: string
  /** Decides which cells are due (shift ended); the rest render as pending. */
  clock: DueClock
  supervisorFilter: string | null
  onCellClick: (assignmentId: string, day: string) => void
}) {
  if (rows.length === 0) {
    return (
      <div className="rounded-lg border border-dashed p-8 text-center text-sm text-gray-500">
        No active inspection assignments for this detachment.
      </div>
    )
  }
  const days = rows[0].cells.map((c) => c.day)
  const dayLabel = (d: string) => `${Number(d.slice(8, 10))}` // day-of-month; full date in title attr

  return (
    <div>
      <ScrollHintRow>
        <table className="w-full border-separate border-spacing-0 text-sm"
          style={{ minWidth: `${240 + days.length * 52}px` }}>
          <thead>
            <tr>
              <th scope="col" className="sticky left-0 z-10 border-b bg-white p-2 text-left font-medium">Area</th>
              {days.map((d) => (
                <th key={d} title={d} scope="col"
                  className={`border-b p-1 text-center font-medium ${d === today ? 'text-blue-700' : 'text-gray-500'}`}
                  style={{ minWidth: '48px' }}>
                  {dayLabel(d)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.assignmentId}>
                <th scope="row" className="sticky left-0 z-10 border-b bg-white p-2 text-left font-normal">
                  <div className="font-medium">{row.areaCode}</div>
                  <div className="text-xs text-gray-500">{row.areaName} · {row.shift}</div>
                </th>
                {row.cells.map((c) => {
                  const state = cellState(c, clock.nowMs, clock.windows)
                  // Nothing required and nothing filed yet reads better as the pending dash than '0/0'.
                  const future = state === 'pending' || (state === 'in-progress' && c.required <= 0 && c.filed === 0)
                  const inProgress = state === 'in-progress' && !future
                  const band = complianceBand(c.filed, c.required)
                  const pct = cellPct(c.filed, c.required)
                  // Matches buildScorecards' NO_DAR bucket exactly: no DAR filed
                  // that day, OR a DAR filed with the supervisory post unmanned.
                  const unattributed = !c.dar_filed || !c.supervisor_employee_id
                  const dimmed = supervisorFilter !== null && (
                    supervisorFilter === NO_DAR_KEY
                      ? !unattributed
                      : c.supervisor_employee_id !== supervisorFilter)
                  const label = `${row.areaCode} ${c.day} · ${cellAttributionLabel(c)} · ${formatCellCount(c.filed, c.required)}${inProgress ? ' · in progress (not counted yet)' : ''}`
                  return (
                    <td key={c.day} className="border-b p-0.5 text-center">
                      {future ? (
                        <div className="py-2 text-gray-300" aria-hidden="true">—</div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => onCellClick(row.assignmentId, c.day)}
                          title={label}
                          aria-label={label}
                          className={`flex min-h-[44px] w-full flex-col items-center justify-center rounded px-1 py-1 tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${inProgress ? IN_PROGRESS_CLASS : BAND_CLASS[band]} ${dimmed ? 'opacity-25' : ''} ${c.day === today ? 'ring-1 ring-blue-400' : ''}`}
                        >
                          <span className="block text-xs font-semibold">
                            {inProgress ? formatCellCount(c.filed, c.required) : c.filed > c.required ? formatCellCount(c.filed, c.required) : pct === null ? '—' : `${pct}%`}
                          </span>
                          {/* Over-filed cells put the fraction on the big line — a second
                              identical fraction here reads as a glitch, so keep only the
                              unattributed marker in that case. */}
                          {inProgress ? (
                            <span className="block text-[10px] opacity-75">in progress</span>
                          ) : (c.filed <= c.required || unattributed) && (
                            <span className="block text-[10px] opacity-75">
                              {c.filed > c.required ? '*' : <>{formatCellCount(c.filed, c.required)}{unattributed && ' *'}</>}
                            </span>
                          )}
                        </button>
                      )}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollHintRow>
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-gray-600">
        {LEGEND.map((item) => (
          <span key={item.label} className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className={`inline-block h-3 w-3 rounded border border-black/10 ${item.swatch}`} />
            {item.label}
          </span>
        ))}
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden="true" className="inline-block w-3 text-center leading-none text-gray-300">—</span>
          shift not started
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden="true" className={`inline-block h-3 w-3 rounded ${IN_PROGRESS_CLASS}`} />
          in progress (shift not ended — not counted yet)
        </span>
      </div>
      <p className="mt-1 text-xs text-gray-500">
        n/m = filed/required — shown in place of the % when filed exceeds required (over-filing) ·
        * no DAR filed (or supervisory post unmanned) that day
      </p>
    </div>
  )
}
