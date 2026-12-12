// The one licence chip on the three screens (supervisors-portal roster, its sound-off cell, the admin arrival sound-offs page): a posted,
// in-scope person whose security licence is expired (red), has no date (red, with the tooltip) or has a renewal awaiting check (amber).
// `valid` draws nothing. Plain props only (a string state and a date key), so it crosses the RSC boundary from a server loader.
import { LICENCE_CHIP_LABELS, LICENCE_MISSING_TOOLTIP, type LicenceBlockState } from '@/lib/doc201/licence-posting-state'
import { licenceBlockMessage } from '@/lib/movements/licence-gate'

export type LicenceDutyChipState = 'valid' | LicenceBlockState | 'pending_renewal'

export default function LicenceDutyChip({ state, date }: { state: LicenceDutyChipState; date?: string | null }) {
  if (state === 'valid') return null
  const red = state === 'expired' || state === 'missing'
  const title =
    state === 'missing' ? LICENCE_MISSING_TOOLTIP
    : state === 'expired' ? licenceBlockMessage('expired', date ?? null)
    : 'A renewed licence was submitted and is waiting to be checked.'
  return (
    <span
      data-testid="licence-duty-chip"
      data-state={state}
      title={title}
      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${
        red ? 'border-red-300 bg-red-50 text-red-700' : 'border-amber-300 bg-amber-50 text-amber-800'
      }`}
    >
      {LICENCE_CHIP_LABELS[state]}
    </span>
  )
}
