// components/admin/bulk/BulkBar.tsx
'use client'

import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export type BulkBarAction = {
  key: string
  label: string
  tone?: 'default' | 'primary' | 'danger'
  onClick: () => void
  disabled?: boolean
}

/**
 * Floating "N selected" bar for a list/section. Presentational: the caller owns
 * selection state and supplies the actions. Sits sticky at the bottom of its
 * section so multiple stacked sections can each show their own bar.
 */
export default function BulkBar({
  count,
  actions,
  onClear,
  selectAll,
}: {
  count: number
  actions: BulkBarAction[]
  onClear: () => void
  selectAll?: { label: string; onClick: () => void } | null
}) {
  const toneClass = (tone?: string) =>
    tone === 'danger'
      ? 'bg-red-600 text-white hover:bg-red-700'
      : tone === 'primary'
      ? 'bg-blue-600 text-white hover:bg-blue-700'
      : 'bg-white text-gray-700 border border-gray-300 hover:bg-gray-50'

  return (
    <div className="sticky bottom-3 z-30 mt-3 flex flex-wrap items-center gap-3 rounded-xl border border-gray-300 bg-white/95 px-4 py-2.5 shadow-lg backdrop-blur supports-[backdrop-filter]:bg-white/80">
      <span className="text-sm font-semibold text-gray-900" aria-live="polite">
        {count} selected
      </span>
      {selectAll && (
        <button
          type="button"
          onClick={selectAll.onClick}
          className={cn('text-xs font-medium text-blue-600 hover:text-blue-800 underline', TAP_MD)}
        >
          {selectAll.label}
        </button>
      )}
      <button
        type="button"
        onClick={onClear}
        className={cn('text-xs text-gray-500 hover:text-gray-800 underline', TAP_MD)}
      >
        Clear
      </button>
      <div className="ml-auto flex flex-wrap items-center gap-2">
        {actions.map((a) => (
          <button
            key={a.key}
            type="button"
            onClick={a.onClick}
            disabled={a.disabled}
            className={`text-xs font-semibold rounded-md px-3 py-1.5 disabled:opacity-50 ${toneClass(a.tone)} ${TAP_MD}`}
          >
            {a.label}
          </button>
        ))}
      </div>
    </div>
  )
}
