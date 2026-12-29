// components/post-proposals/ReconciliationCounter.tsx — renders an
// already-computed GateResult (see lib/post-proposals/gate.ts). The caller
// (ProposalEditor) memoises `evaluateGate(...)` once per state change and
// passes the plain result down here — this component does no computation of
// its own over the 134-row live/items arrays, only over the 14 GateResult
// cells, so it stays cheap regardless of grid size.
'use client'

import type { GateResult } from '@/lib/post-proposals/gate'
import { describeCell } from '@/lib/post-proposals/gate'
import { WEEKDAYS } from '@/lib/post-proposals/types'

const SHIFT_LABEL = { DS: 'day-shift', NS: 'night-shift' } as const

function shiftHeadline(gate: GateResult, shift: 'DS' | 'NS') {
  const cells = gate.cells.filter(c => c.shift === shift)
  const proposed = Math.max(0, ...cells.map(c => c.after))
  const authorized = Math.max(0, ...cells.map(c => c.authorized))
  return { proposed, authorized, matches: proposed === authorized }
}

export function ReconciliationCounter({ gate }: { gate: GateResult }) {
  const ds = shiftHeadline(gate, 'DS')
  const ns = shiftHeadline(gate, 'NS')
  const allMatch = ds.matches && ns.matches && gate.blocking.length === 0

  return (
    <div className="rounded-lg border border-zinc-200 bg-zinc-50 p-3 text-sm">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-medium text-zinc-900">
        <span>
          {ds.proposed} DS / {ns.proposed} NS proposed
        </span>
        <span className="text-zinc-400">·</span>
        <span>
          IDOF authorizes {ds.authorized} / {ns.authorized}
        </span>
        <span className="text-zinc-400">·</span>
        <span className={allMatch ? 'text-emerald-700' : 'text-amber-700'}>
          {allMatch ? 'match' : 'review needed'}
        </span>
      </div>

      {/* Seven day columns, not seven rows, so it stays short and fits a phone without scrolling sideways. */}
      <table className="mt-2 w-full max-w-md table-fixed text-center text-xs text-foreground">
        <caption className="text-left text-muted-foreground">Posts on each day after these changes</caption>
        <thead>
          <tr>
            <th scope="col"><span className="sr-only">Shift</span></th>
            {WEEKDAYS.map(dow => <th key={dow} scope="col" className="py-1 font-medium capitalize">{dow.slice(0, 3)}</th>)}
          </tr>
        </thead>
        <tbody>
          {(['DS', 'NS'] as const).map(shift => (
            <tr key={shift} className="border-t">
              <th scope="row" className="py-1 text-left font-medium">{shift}</th>
              {gate.cells.filter(c => c.shift === shift).map(c => <td key={c.dow} className="py-1 tabular-nums">{c.after + c.temporaryAfter}</td>)}
            </tr>
          ))}
        </tbody>
      </table>

      {gate.blocking.length > 0 && (
        <ul className="mt-2 space-y-0.5">
          {gate.blocking.map(c => (
            <li key={`${c.shift}-${c.dow}`} className="rounded bg-rose-50 px-2 py-1 text-xs text-rose-800">
              {describeCell(c)} — over IDOF authorization for {SHIFT_LABEL[c.shift]}
            </li>
          ))}
        </ul>
      )}

      {gate.shortfalls.length > 0 && (
        <ul className="mt-2 space-y-0.5">
          {gate.shortfalls.map(c => (
            <li key={`sf-${c.shift}-${c.dow}`} className="rounded bg-amber-50 px-2 py-1 text-xs text-amber-800">
              {describeCell(c)} — below the authorized total (permanent + temporary)
            </li>
          ))}
        </ul>
      )}

      {gate.needsIdofLink && (
        <p className="mt-2 rounded bg-amber-50 px-2 py-1 text-xs text-amber-800">
          Duty-hour change — IDOF link required at approval.
        </p>
      )}

      {gate.hasDeactivation && (
        <p className="mt-2 text-xs text-zinc-500">Includes at least one post deactivation.</p>
      )}
    </div>
  )
}
