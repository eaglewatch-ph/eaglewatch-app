'use client'

// Cards / Table segmented control. Pairs with `useTableView` (lib/use-table-view).
// Used on list surfaces (Critical Incidents, Guard Requests, …) to let users
// switch between a phone-friendly card layout and the dense table.
import type { TableView } from '@/lib/use-table-view'
import { TAP_MD } from '@/lib/ui/tap-target'

export default function ViewToggle({
  view,
  onChange,
  className = '',
}: {
  view: TableView
  onChange: (v: TableView) => void
  className?: string
}) {
  const base =
    'inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ' +
    TAP_MD
  const on = 'bg-blue-600 text-white'
  const off = 'bg-white text-gray-600 hover:bg-gray-50'
  return (
    <div role="group" aria-label="View mode" className={`inline-flex rounded-lg border border-gray-300 overflow-hidden ${className}`}>
      <button type="button" aria-pressed={view === 'cards'} onClick={() => onChange('cards')} className={`${base} ${view === 'cards' ? on : off}`}>
        <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
          <rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" />
          <rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" />
        </svg>
        Cards
      </button>
      <button type="button" aria-pressed={view === 'table'} onClick={() => onChange('table')} className={`${base} ${view === 'table' ? on : off}`}>
        <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
          <path d="M3 5h18M3 12h18M3 19h18" />
        </svg>
        Table
      </button>
    </div>
  )
}
