'use client'

import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import { FormField } from './FormShell'
import PendingClosedStoreChip, { type StoreState } from '@/components/movements/PendingClosedStoreChip'

// Type-ahead detachment field for the per-type movement forms. Replaces the
// old native <select> that dumped the full ~630-detachment list (impossible to
// scroll on a phone). Wraps the shared DetachmentPicker (debounced
// server-search via searchDetachments) and resolves the current value's label
// from the `detachments` list the form already holds, so the initially-picked
// detachment shows its name without a round-trip.
export default function DetachmentField({
  detachments,
  value,
  onChange,
  label = 'Detachment',
  required = false,
  reviewStatus,
}: {
  detachments: { id: string; name: string; status?: string | null; end_date?: string | null }[]
  value: string
  onChange: (id: string) => void
  label?: string
  required?: boolean
  /** X3: the movement's review status. With it, a PENDING movement whose selected store has since closed shows the "Closed" chip.
   *  Reads status / end_date from the list entry; absent or non-pending: nothing. */
  reviewStatus?: string | null
}) {
  const current = detachments.find((d) => d.id === value)
  const currentName = current?.name ?? ''
  const store: StoreState | null = current ? { status: current.status, end_date: current.end_date } : null
  return (
    <FormField label={label} required={required}>
      <DetachmentPicker
        name="_detachment_picker"
        defaultValue={value}
        defaultLabel={currentName}
        placeholder="Search detachment by name…"
        onChange={(d) => onChange(d?.id ?? '')}
      />
      {reviewStatus ? (
        <div className="mt-1.5">
          <PendingClosedStoreChip reviewStatus={reviewStatus} store={store} />
        </div>
      ) : null}
    </FormField>
  )
}
