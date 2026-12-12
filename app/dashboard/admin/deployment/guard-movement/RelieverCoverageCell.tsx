// Shared, presentational Relievers + MDDBDO cell for the Coverage column.
//
// Display-only (no 'use client' needed — pure JSX off plain data). It is
// imported into the client bundles of TrackerSection / MovementMobileCardList
// and the queue config's column/mobile renders (which themselves run client-
// side), so this opens NO new Server→Client serialization boundary — the
// `PoolFigures` it receives is plain numbers/strings.
//
// Renders nothing when there is no live reliever math to show (the New Guards /
// Records tabs never enable `withRelievers`, so `result` is undefined there; a
// detachment with no `reliever_ratio` has `k === null` → also blank). This is
// the single gate that keeps the cell off the tabs it shouldn't appear on.
//
// Three plain lines (Out Guards mock-up v5):
//   Relievers: 1 / 2
//   MDDBDO: 3.2 / 4  (?)
//   [Lacking - 1]     — or "Excess - N" / "Complete"

import type { PoolFigures, RelieverStatus, MddbdoState } from '@/lib/demand/relievers'

const RELIEVER_STATUS_PILL: Record<RelieverStatus, string> = {
  LACKING:  'border-red-200 bg-red-50 text-red-700',
  COMPLETE: 'border-green-200 bg-green-50 text-green-800',
  EXCESS:   'border-sky-200 bg-sky-50 text-sky-800',
}

const MDDBDO_TEXT: Record<MddbdoState, string> = {
  compliant:    'text-green-700',
  warning:      'text-amber-700',
  noncompliant: 'text-rose-700',
  undefined:    'text-gray-400',
}

const MDDBDO_HELP = "Guards per reliever at this post, against the post's target"

/** Regular guards are short of what the post needs today (the reliever math clamps this away: relieversNeeded rounds down, cushion floors at 0). */
const regularsShort = (result: Pick<PoolFigures, 'regularGap'>) => result.regularGap < 0

/** Pill text: Lacking - N (relievers short), plain Lacking (regular guards short), Excess - N (relievers over what is needed), or Complete. */
export function relieverPillText(result: Pick<PoolFigures, 'status' | 'lackingRelievers' | 'cushion' | 'relieversNeeded' | 'regularGap'>): string {
  if (result.status === 'LACKING') return `Lacking - ${result.lackingRelievers}`
  if (regularsShort(result)) return 'Lacking'
  if (result.status === 'EXCESS') return `Excess - ${result.cushion - result.relieversNeeded}`
  return 'Complete'
}

/** True when the cell has figures to show (same gate the render uses). */
export function hasRelieverFigures(result?: PoolFigures | null): result is PoolFigures {
  // No result (tab without withRelievers), no ratio (k null), or no IDOF-derived demand
  // (requiredRegularWeek 0 → "0/0 Complete" would falsely read as fully-staffed) → blank.
  // `reliever_ratio` is NOT NULL DEFAULT '5:1', so the k-null branch never fires for real
  // detachments — the requiredRegularWeek guard is what actually hides no-IDOF rows.
  return !!result && result.k !== null && result.requiredRegularWeek > 0
}

export default function RelieverCoverageCell({ result }: { result?: PoolFigures | null }) {
  if (!hasRelieverFigures(result)) return null

  const mddbdoText = result.mddbdo != null ? result.mddbdo.toFixed(1) : '—'

  return (
    <div className="space-y-1.5 leading-tight text-[13px] text-gray-700">
      <div className="grid grid-cols-[auto_1fr] items-center gap-x-1.5 gap-y-0.5">
        <span>Relievers:</span>
        <b className="tabular-nums text-gray-900" data-testid="reliever-count">
          {result.cushion} / {result.relieversNeeded}
        </b>
        <span>MDDBDO:</span>
        <span className="inline-flex items-center gap-1">
          <b className={`tabular-nums ${MDDBDO_TEXT[result.mddbdoState]}`} data-testid="mddbdo-value">
            {mddbdoText} / {result.k}
          </b>
          {/* tap-ok: 16px "?" explainer sitting inline in a data cell, as in the approved mock-up; it opens nothing. */}
          <button
            type="button"
            aria-label={`What MDDBDO means: ${MDDBDO_HELP.charAt(0).toLowerCase()}${MDDBDO_HELP.slice(1)}`}
            title={MDDBDO_HELP}
            className="h-4 w-4 shrink-0 rounded-full border border-gray-400 bg-white p-0 text-[10px] font-bold leading-none text-gray-600"
          >
            ?
          </button>
        </span>
      </div>
      <div>
        <span
          className={`inline-block rounded-full border px-2 py-0.5 text-xs font-semibold ${RELIEVER_STATUS_PILL[regularsShort(result) ? 'LACKING' : result.status]}`}
          title={regularsShort(result)
            ? `${-result.regularGap} regular guard${result.regularGap === -1 ? '' : 's'} short of the post's requirement today`
            : `${result.cushion} relievers (on-duty cushion) vs ${result.relieversNeeded} required`}
          data-testid="reliever-pill"
        >
          {relieverPillText(result)}
        </span>
      </div>
    </div>
  )
}
