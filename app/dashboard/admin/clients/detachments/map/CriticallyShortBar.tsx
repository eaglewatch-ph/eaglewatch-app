'use client'
import { useEffect, useRef, useState } from 'react'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export type CriticallyShortSite = { id: string; name: string; gap: number }

// Bulk-action bar shown over the already-filtered critically-short (red) set.
// Export is always available (clients-view); the roster worklist is gated on
// deployment access (canRoster) — matching the per-pin "Staff this site" link.
export function CriticallyShortBar({
  count, sites, canRoster, onExport, exporting,
}: {
  count: number
  sites: CriticallyShortSite[]
  canRoster: boolean
  onExport: () => void
  exporting: boolean
}) {
  const [open, setOpen] = useState(false)
  const worklistRef = useRef<HTMLDivElement>(null)

  // Close on outside click / Escape — mirrors the queue-page ColumnControls popover.
  useEffect(() => {
    if (!open) return
    function onDoc(e: MouseEvent) {
      if (worklistRef.current && !worklistRef.current.contains(e.target as Node)) setOpen(false)
    }
    function onKey(e: KeyboardEvent) { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey) }
  }, [open])

  return (
    <div
      data-testid="critically-short-bar"
      className="flex flex-wrap items-center gap-2 rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800"
    >
      <span className="inline-flex items-center gap-1">
        <span style={{ color: '#dc2626' }} aria-hidden="true">●</span>
        <strong>{count}</strong> critically short
      </span>
      <span className="flex-1" />
      <button
        type="button"
        onClick={onExport}
        disabled={exporting}
        data-testid="critically-short-export"
        className={cn(TAP_MD, 'inline-flex items-center gap-1 rounded-md border border-rose-300 bg-white px-2.5 py-1 font-medium text-rose-700 shadow-sm hover:bg-rose-50 disabled:opacity-60')}
      >
        {exporting ? 'Exporting…' : 'Export CSV'}
      </button>
      {canRoster && (
        <div className="relative" ref={worklistRef}>
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            data-testid="critically-short-worklist-toggle"
            className={cn(TAP_MD, 'inline-flex items-center gap-1 rounded-md border border-rose-300 bg-white px-2.5 py-1 font-medium text-rose-700 shadow-sm hover:bg-rose-50')}
          >
            Roster worklist
          </button>
          {open && (
            <div
              data-testid="critically-short-worklist"
              className="absolute right-0 z-[1600] mt-1 max-h-80 w-80 overflow-auto rounded-md border border-gray-200 bg-white p-2 text-gray-700 shadow-lg"
            >
              {sites.length === 0 ? (
                <p className="px-2 py-1.5 text-xs text-gray-400">No critically-short sites.</p>
              ) : (
                <ul className="divide-y divide-gray-100">
                  {sites.map((s) => (
                    <li key={s.id} className="flex items-center justify-between gap-2 px-2 py-1.5">
                      <span className="min-w-0 flex-1 truncate" title={s.name}>{s.name}</span>
                      <span className="shrink-0 text-xs text-rose-700">{s.gap} short</span>
                      <a
                        href={`/dashboard/admin/deployment/roster-builder?detachmentId=${s.id}`}
                        className={cn(TAP_MD, 'inline-flex shrink-0 items-center rounded bg-rose-600 px-2 py-0.5 text-xs font-semibold text-white hover:bg-rose-700')}
                      >
                        Staff →
                      </a>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export default CriticallyShortBar
