'use client'

// Desktop-only "card columns" segmented control: [ 1 | 2 | 3 ]. Shown only in
// card view (the caller gates rendering). Hidden on phones — mobile is always a
// single column. Styling matches the Cards/Table toggle in QueuePageShell.
import { Columns3 } from 'lucide-react'
import type { CardCols } from '@/lib/use-card-columns'

const OPTIONS: CardCols[] = [1, 2, 3]

export default function CardColumnsControl({
  value,
  onChange,
  className = '',
}: {
  value: CardCols
  onChange: (n: CardCols) => void
  className?: string
}) {
  return (
    <div
      role="group"
      aria-label="Card columns"
      className={`hidden md:inline-flex items-center rounded-md border border-gray-300 overflow-hidden ${className}`}
    >
      <span className="px-2 text-gray-400" aria-hidden="true">
        <Columns3 className="w-3.5 h-3.5" />
      </span>
      {OPTIONS.map((n) => (
        // tap-ok: this component's own root (line 24 above) is `hidden md:inline-flex` —
        // it never renders below `md` on any call site (verified: every call site passes
        // only value/onChange, none overrides display via the appended className prop), so
        // a phone can never reach this button and TAP_MD would be inert here.
        <button
          key={n}
          type="button"
          onClick={() => onChange(n)}
          aria-pressed={value === n}
          aria-label={`${n} column${n > 1 ? 's' : ''}`}
          className={`px-2.5 py-1.5 text-sm font-medium border-l border-gray-300 ${
            value === n ? 'bg-gray-900 text-white' : 'bg-white text-gray-700'
          }`}
        >
          {n}
        </button>
      ))}
    </div>
  )
}
