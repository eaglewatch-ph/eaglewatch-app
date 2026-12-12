'use client'

import SearchableSelect from '@/components/SearchableSelect'
import { TAP_MD } from '@/lib/ui/tap-target'

export interface SaOption {
  /** Stable key the parent filters on (a submitter `sa_id`, or an SA-in-charge key). */
  id: string
  name: string
}

interface Props {
  /** Selected SA key. Empty string means "All SA". */
  value: string
  onChange: (saId: string) => void
  options: SaOption[]
  /** The viewing user's own SA key, if they are a Security Assistant. When set
   *  and not currently selected, a "Just me" shortcut is shown. */
  selfId?: string | null
  placeholder?: string
  emptyText?: string
  className?: string
  ariaLabel?: string
}

/**
 * Shared "filter by Security Assistant" control for the SA report dashboards.
 *
 * Presentational only — it owns the dropdown UI, the "All SA" empty state, and
 * the optional "Just me" shortcut. The parent decides what `value` *means* for
 * its data (a submitter `sa_id` on Critical Incident / Soundoff / Inspection,
 * or an SA-in-charge key on the UIR queues), so the two different matching
 * models stay where they belong and aren't forced behind one abstraction.
 */
export default function SaFilterSelect({
  value,
  onChange,
  options,
  selfId,
  placeholder = 'All SA',
  emptyText = 'No matching SA.',
  className,
  ariaLabel = 'Filter by Security Assistant',
}: Props) {
  const showJustMe = !!selfId && value !== selfId
  return (
    <div className={`flex items-center gap-1.5 ${className ?? ''}`}>
      <SearchableSelect
        value={value}
        onChange={onChange}
        options={options.map((o) => ({ value: o.id, label: o.name }))}
        placeholder={placeholder}
        emptyText={emptyText}
        ariaLabel={ariaLabel}
        className="min-w-[200px]"
      />
      {showJustMe && (
        <button
          type="button"
          onClick={() => onChange(selfId as string)}
          // `TAP_MD` to match the SearchableSelect trigger it sits beside — the
          // two controls are one row, so they have to grow and shrink together
          // or the shortcut ends up a 34px button glued to a 44px one.
          className={`inline-flex items-center whitespace-nowrap rounded-lg border border-gray-300 px-2.5 py-2 text-xs font-medium text-gray-600 hover:bg-gray-50 transition-colors ${TAP_MD}`}
          title="Show only my submissions"
        >
          Just me
        </button>
      )}
    </div>
  )
}
