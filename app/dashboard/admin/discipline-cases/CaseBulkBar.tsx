'use client'

// Thin local bulk-action bar for the Discipline Cases workbench. Adapts the
// queue-page BulkActionBar *pattern* (fixed bottom-centred pill + count + actions
// + clear) without its BulkSelection/filter-mode coupling — the workbench owns a
// simple per-tab Set<rowKey> selection, so a plain {count, actions, onClear} bar fits.

import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export type BulkAction = {
  key: string
  label: string
  onRun: () => void
  disabled?: boolean
  disabledReason?: string
  tone?: 'default' | 'primary' | 'amber'
}

export function CaseBulkBar({ count, actions, onClear, hint }: {
  count: number
  actions: BulkAction[]
  onClear: () => void
  /** Optional secondary line, e.g. "3 of 5 eligible". */
  hint?: string
}) {
  if (count === 0) return null
  return (
    <div className="fixed inset-x-0 bottom-0 z-30 flex justify-center p-3 pointer-events-none">
      <div className="pointer-events-auto flex flex-wrap items-center justify-center gap-2 rounded-full bg-gray-900 px-4 py-2 text-sm text-white shadow-lg">
        <span role="status" aria-live="polite" className="font-medium">{count} selected</span>
        {hint && <span className="text-xs text-gray-300">· {hint}</span>}
        <span className="mx-1 h-4 w-px bg-white/20" aria-hidden="true" />
        {actions.map((a) => (
          <button
            key={a.key}
            type="button"
            onClick={a.onRun}
            disabled={a.disabled}
            title={a.disabled ? a.disabledReason : undefined}
            className={cn(
              TAP_MD,
              'rounded-full px-3 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40',
              a.tone === 'amber'
                ? 'bg-amber-400 text-amber-950 hover:bg-amber-300'
                : a.tone === 'primary'
                  ? 'bg-white text-gray-900 hover:bg-gray-100'
                  : 'bg-white/15 hover:bg-white/25',
            )}
          >
            {a.label}
          </button>
        ))}
        <button type="button" onClick={onClear} className={cn(TAP_MD, 'ml-1 text-xs text-gray-300 hover:text-white')}>
          Clear
        </button>
      </div>
    </div>
  )
}
