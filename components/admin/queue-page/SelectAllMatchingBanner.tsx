// components/admin/queue-page/SelectAllMatchingBanner.tsx
//
// "Select all N matching" escalation (spec §4.2, §7.6). Sits between the
// sections and the bulk bar. Two states:
//  - ids-mode: when the filter matches more rows than are picked, offer to
//    escalate to filter-mode (one explicit button — never a one-tap chip).
//  - filter-mode: show the live "all N matching selected" summary + a control
//    to drop back to manual selection.
// Renders null unless the consumer supplied selectAllMatching (dormant for the
// 3 legacy consumers).

'use client'

import { selectAllMembershipKey, type SelectAllMatchingConfig } from './bulk-selection'
import type { FilterMode } from './BulkSelectionContext'
import { TAP_MD } from '@/lib/ui/tap-target'

type Props = {
  selectionMode: 'ids' | 'filter'
  /** count of explicitly-picked rows (ids-mode map size). */
  pickedCount: number
  /** the perceived selection count (ids-mode = picked; filter-mode = matching − excluded). */
  effectiveCount: number
  selectAllMatching?: SelectAllMatchingConfig
  onEnterFilterMode: (m: FilterMode) => void
  onExit: () => void
}

export default function SelectAllMatchingBanner(props: Props) {
  const cfg = props.selectAllMatching
  if (!cfg) return null
  const noun = cfg.noun ?? 'item'
  const nounPlural = `${noun}s`

  if (props.selectionMode === 'filter') {
    return (
      <div className="flex flex-wrap items-center justify-center gap-2 rounded-md bg-gray-900 px-3 py-2 text-sm text-white">
        <span role="status" aria-live="polite" aria-atomic="true">
          {`All ${props.effectiveCount} ${nounPlural} matching (${cfg.filterSummary}) selected.`}
        </span>
        <button
          type="button"
          onClick={props.onExit}
          className={`rounded border border-white/30 px-2 py-1 text-xs font-medium hover:bg-white/10 inline-flex items-center ${TAP_MD}`}
        >
          Clear selection
        </button>
      </div>
    )
  }

  // ids-mode: only offer when there is more to select than is already picked.
  if (props.pickedCount === 0 || props.pickedCount >= cfg.totalMatching) return null

  return (
    <div className="flex flex-wrap items-center justify-center gap-2 rounded-md bg-blue-50 px-3 py-2 text-sm text-blue-900">
      <span>{props.pickedCount} on this view selected.</span>
      <button
        type="button"
        onClick={() => props.onEnterFilterMode({
          filter: cfg.filter, totalMatching: cfg.totalMatching, filterSummary: cfg.filterSummary, noun: cfg.noun,
          membershipKey: selectAllMembershipKey(cfg),
        })}
        className={`rounded border border-blue-300 bg-white px-2 py-1 text-xs font-medium text-blue-800 hover:bg-blue-100 inline-flex items-center ${TAP_MD}`}
      >
        Select all {cfg.totalMatching} {nounPlural} matching
      </button>
    </div>
  )
}
