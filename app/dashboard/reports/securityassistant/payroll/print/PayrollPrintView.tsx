'use client'

import { useMemo, useRef } from 'react'
import type { PayrollGrid } from '@/lib/sa-payroll/grid-builder'
import { formatMins } from '@/lib/sa-payroll/format'
import { useAutoPrint } from '@/lib/print/useAutoPrint'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import AppWindowPrintTip from '@/components/print/AppWindowPrintTip'

interface Props {
  grid: PayrollGrid
  saName: string
  periodCode: string
  startDate: string
  endDate: string
  reviewStatus: string
  submittedAt: string | null
  /** Admin ticks per day (name + formatted time). undefined = no "Reviewed by" row (SAs and non-elevated viewers); null = unreadable. */
  reviewers?: Record<string, { name: string; time: string }[]> | null
}

const STATUS_LABEL: Record<string, string> = {
  approved: 'APPROVED', denied: 'DENIED', pending: 'PENDING REVIEW',
}

function fmtDay(iso: string) {
  return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-PH', { weekday: 'short', timeZone: 'UTC' }).toUpperCase()
}
function dayNum(iso: string) {
  return new Date(iso + 'T12:00:00Z').getUTCDate()
}

export default function PayrollPrintView({ grid, saName, periodCode, startDate, endDate, reviewStatus, submittedAt, reviewers }: Props) {
  const rootRef = useRef<HTMLDivElement>(null)
  const printNow = useAutoPrint(rootRef, true)

  // Merge key must include the stacked "extra" slot — otherwise two adjacent
  // hours with the same primary but different extras would collapse and the
  // extra (typically a sound-off start/end) would silently disappear in print.
  const mergeKey = (c: NonNullable<typeof grid.cells[string][string]>) => {
    const ex = c.extra
    return `${c.source}|${c.label}||${ex ? `${ex.source}|${ex.label}` : ''}`
  }

  const cellPlan = useMemo(() => {
    const plan: Record<string, Record<string, { skip: boolean; rowSpan: number }>> = {}
    for (const d of grid.dates) {
      plan[d] = {}
      let i = 0
      while (i < grid.hours.length) {
        const h = grid.hours[i]
        const c = grid.cells[d][h]
        if (!c) { plan[d][h] = { skip: false, rowSpan: 1 }; i++; continue }
        const key = mergeKey(c)
        let j = i + 1
        while (j < grid.hours.length) {
          const next = grid.cells[d][grid.hours[j]]
          if (!next) break
          if (mergeKey(next) !== key) break
          j++
        }
        const span = j - i
        plan[d][h] = { skip: false, rowSpan: span }
        for (let k = i + 1; k < j; k++) plan[d][grid.hours[k]] = { skip: true, rowSpan: 1 }
        i = j
      }
    }
    return plan
  }, [grid])

  const monthYear = new Date(startDate + 'T12:00:00Z').toLocaleDateString('en-PH', {
    month: 'long', year: 'numeric', timeZone: 'UTC',
  })

  return (
    <div ref={rootRef} className="print-root">
      <style>{`
        @page { size: A4 landscape; margin: 8mm; }
        html, body { background: white; }
        /* Isolation from the app chrome (the sidebar, the bell, toasts, the
           install prompt) is the shared .print-root rule in app/globals.css —
           a tag list (aside, nav, header) let fixed/portal overlays through. */
        .print-root { font-family: Arial, Helvetica, sans-serif; color: black; padding: 4mm; }
        .print-root table { border-collapse: collapse; width: 100%; }
        .print-root th, .print-root td { border: 1px solid #111; padding: 2px 4px; font-size: 9px; text-align: center; }
        .print-root th { background: #eee; }
        .print-root .hour-col { text-align: left; font-family: monospace; white-space: nowrap; }
        .print-root .bucket-label { text-align: left; font-weight: bold; background: #f5f5f5; }
        .print-root .title { font-size: 14px; font-weight: bold; letter-spacing: .05em; }
        .print-root .meta { display: flex; flex-wrap: wrap; gap: 12px; font-size: 11px; border-bottom: 1px solid #111; padding-bottom: 6px; margin-bottom: 6px; }
        .print-root .meta strong { text-transform: uppercase; font-size: 10px; letter-spacing: .05em; color: #333; }
        .print-root .sig-row { display: grid; grid-template-columns: repeat(6, 1fr); gap: 16px; margin-top: 16px; }
        .print-root .sig { text-align: center; font-size: 10px; padding-top: 24px; border-top: 1px solid #111; }
        @media screen { .print-root { max-width: 1100px; margin: 0 auto; padding: 16px; } .print-root .toolbar { margin-bottom: 12px; } }
        @media print { .print-root .toolbar { display: none; } }
      `}</style>

      <div className="toolbar">
        <button onClick={printNow} className={cn('inline-flex items-center text-sm border border-gray-300 rounded px-3 py-1 bg-white', TAP_ALWAYS)}>
          Print
        </button>
        <AppWindowPrintTip className="ml-2" />
      </div>

      <div className="title">SECURITY SERVICES — WEEKLY ACCOMPLISHMENT FORM</div>
      <div className="meta">
        <div><strong>Name:</strong> {saName}</div>
        <div><strong>Position:</strong> SECURITY ASSISTANT</div>
        <div><strong>Period:</strong> {periodCode}</div>
        <div><strong>Month:</strong> {monthYear}</div>
        <div><strong>Range:</strong> {startDate} → {endDate}</div>
        <div><strong>Status:</strong> {submittedAt ? (STATUS_LABEL[reviewStatus] ?? reviewStatus.toUpperCase()) : 'DRAFT'}</div>
      </div>

      <table>
        <thead>
          <tr>
            <th className="hour-col">Date</th>
            {grid.dates.map((d) => (
              <th key={d}>{dayNum(d)}</th>
            ))}
          </tr>
          <tr>
            <th className="hour-col">Day</th>
            {grid.dates.map((d) => (
              <th key={d}>{fmtDay(d)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {grid.hours.map((h) => {
            const endH = String(parseInt(h.slice(0, 2), 10) + 1).padStart(2, '0') + ':00'
            return (
              <tr key={h}>
                <td className="hour-col">{h}–{endH}</td>
                {grid.dates.map((d) => {
                  const info = cellPlan[d][h]
                  if (info.skip) return null
                  const c = grid.cells[d][h]
                  return (
                    <td key={d + h} rowSpan={info.rowSpan}
                      style={!c && grid.shading[d]?.[h] === 'duty' ? { background: '#f0faf4' } : undefined}
                    >
                      {c?.label ?? ''}
                      {c?.extra && (
                        <div style={{ borderTop: '1px dashed #999', marginTop: 2, paddingTop: 2, fontSize: 8 }}>
                          {c.extra.label}
                        </div>
                      )}
                    </td>
                  )
                })}
              </tr>
            )
          })}
          <tr>
            <td className="bucket-label">McDo</td>
            {grid.dates.map((d) => (<td key={d}>{grid.dailyLedger[d].mcdo ? formatMins(grid.dailyLedger[d].mcdo) : ''}</td>))}
          </tr>
          <tr>
            <td className="bucket-label">Operation</td>
            {grid.dates.map((d) => (<td key={d}>{grid.dailyLedger[d].operation ? formatMins(grid.dailyLedger[d].operation) : ''}</td>))}
          </tr>
          <tr>
            <td className="bucket-label">Admin</td>
            {grid.dates.map((d) => (<td key={d}>{grid.dailyLedger[d].admin ? formatMins(grid.dailyLedger[d].admin) : ''}</td>))}
          </tr>
          <tr>
            <td className="bucket-label">Worked</td>
            {grid.dates.map((d) => {
              const mins = grid.dailyLedger[d].workedMins
              return <td key={d}><strong>{mins ? formatMins(mins) : ''}</strong></td>
            })}
          </tr>
          {reviewers !== undefined && (
            <tr>
              <td className="bucket-label">Reviewed by</td>
              {reviewers === null ? (
                <td colSpan={grid.dates.length}>Reviewer record unavailable</td>
              ) : (
                grid.dates.map((d) => (
                  <td key={d} style={{ fontSize: 8 }}>
                    {(reviewers[d] ?? []).map((r, i) => <div key={i}>{r.name}<br />{r.time}</div>)}
                  </td>
                ))
              )}
            </tr>
          )}
        </tbody>
      </table>

      <div style={{ fontSize: 10, marginTop: 8 }}>
        <strong>Summary:</strong>{' '}
        Worked {formatMins(grid.ledger.totals.workedMins)} ·{' '}
        Regular {formatMins(grid.ledger.totals.regularMins)} ·{' '}
        OT {formatMins(grid.ledger.totals.otMins)} ·{' '}
        {grid.ledger.totals.dayOffWorkMins > 0
          ? `Day-off work ${formatMins(grid.ledger.totals.dayOffWorkMins)} · `
          : ''}
        Idle {formatMins(grid.ledger.totals.idleMins)} ·{' '}
        Day-offs {grid.ledger.totals.dayOffCount} ·{' '}
        Cover-ups {grid.ledger.totals.coverupCount}
        {grid.ledger.totals.coverupMins > 0 ? ` (${formatMins(grid.ledger.totals.coverupMins)})` : ''}
        {'  ·  '}
        Buckets: McDo {formatMins(grid.ledger.totals.bucketMins.mcdo)} / Operation {formatMins(grid.ledger.totals.bucketMins.operation)} / Admin {formatMins(grid.ledger.totals.bucketMins.admin)}
      </div>

      <div className="sig-row">
        <div className="sig">{saName}<br />Security Assistant</div>
        <div className="sig">Reviewed By</div>
        <div className="sig">HR Approved</div>
        <div className="sig">OPN Manager</div>
        <div className="sig">Comptroller</div>
        <div className="sig">President</div>
      </div>
    </div>
  )
}
