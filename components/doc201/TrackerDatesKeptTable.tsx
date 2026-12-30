'use client'

import { StatusChip } from '@/components/ui/status-chip'
import type { Doc201TrackerDateKeptRow } from '@/lib/doc201/types'
import { TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/** One kept paper: a guard has one row per document. */
export const trackerRowKey = (r: { employeeId: string; documentTypeId: string }) => `${r.employeeId}:${r.documentTypeId}`

// The dates an old-system file disagrees with, where HR's tracker sheet corrected them: the app's date is kept. On the
// preview each row can be ticked to take the file's date instead; the done view (no `onToggle`) is read-only. A date the
// file has that neither the app nor the sheet's older one had is worth checking, so that group is open.
export default function TrackerDatesKeptTable({
  rows = [],
  total,
  ticked,
  onToggle,
  disabled = false,
}: {
  rows?: Doc201TrackerDateKeptRow[]
  /** The true count; the rows are capped server-side. */
  total: number
  ticked?: ReadonlySet<string>
  onToggle?: (key: string) => void
  disabled?: boolean
}) {
  if (rows.length === 0) return null
  const count = Math.max(total, rows.length)
  const tickedCount = rows.filter((r) => ticked?.has(trackerRowKey(r))).length
  const groups = [
    { kind: 'new_date', title: 'New date in the file: check these', open: true },
    { kind: 'old_date', title: 'Old date again', open: false },
  ] as const
  return (
    <section aria-labelledby="doc201-tracker-kept" className="space-y-2">
      <h2 id="doc201-tracker-kept" className="text-sm font-semibold text-foreground">
        Dates from the tracker sheet: kept ({count})
      </h2>
      <p className="text-xs text-muted-foreground">
        {onToggle
          ? "HR's old system disagrees with dates corrected from HR's tracker sheet. The app's date is kept unless you tick a row to use the file's date."
          : "HR's old system disagreed with dates corrected from HR's tracker sheet. The app's date was kept."}
      </p>
      {rows.length < count && (
        <p className="text-xs text-amber-800">Showing the first {rows.length} of {count}. The rest are kept.</p>
      )}
      {onToggle && (
        <p className="text-sm text-foreground" aria-live="polite">
          {tickedCount} ticked to use the file&apos;s date
        </p>
      )}
      {groups.map((g) => {
        const list = rows.filter((r) => r.kind === g.kind)
        if (list.length === 0) return null
        return (
          <details key={g.kind} className="rounded-lg border border-amber-200 bg-amber-50" open={g.open}>
            <summary className="flex cursor-pointer items-center justify-between px-3 py-2.5 text-sm font-medium text-foreground select-none">
              <span>{g.title}</span>
              <StatusChip tone="warning">{list.length}</StatusChip>
            </summary>
            <div className="max-h-96 overflow-auto border-t border-amber-200">
              <table className="min-w-full text-sm">
                <thead className="bg-amber-100/60 text-xs uppercase text-amber-900">
                  <tr>
                    {/* First, so it is on screen on a phone without scrolling sideways. */}
                    {onToggle && <th className="px-2 py-2 text-left font-medium sm:px-3">Use file</th>}
                    <th className="px-2 py-2 text-left font-medium sm:px-3">Guard</th>
                    <th className="px-2 py-2 text-left font-medium sm:px-3">Document</th>
                    <th className="px-2 py-2 text-left font-medium sm:px-3">App date (kept)</th>
                    <th className="px-2 py-2 text-left font-medium sm:px-3">File date</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-amber-100">
                  {list.map((r) => {
                    const key = trackerRowKey(r)
                    const guard = `${r.guardName}${r.guardCode ? ` (${r.guardCode})` : ''}`
                    return (
                      <tr key={key}>
                        {onToggle && (
                          <td className="px-2 py-1.5 sm:px-3">
                            <label className={cn(TAP_ICON_MD, 'inline-flex cursor-pointer items-center justify-center')}>
                              <input
                                type="checkbox"
                                className="h-4 w-4"
                                aria-label={`Use the file's date for ${guard}, ${r.docLabel}`}
                                checked={ticked?.has(key) ?? false}
                                onChange={() => onToggle(key)}
                                disabled={disabled}
                              />
                            </label>
                          </td>
                        )}
                        <td className="px-2 py-1.5 text-foreground sm:px-3">{guard}</td>
                        <td className="px-2 py-1.5 text-muted-foreground sm:px-3">{r.docLabel}</td>
                        <td className="whitespace-nowrap px-2 py-1.5 text-emerald-700 sm:px-3">{r.existing}</td>
                        <td className="whitespace-nowrap px-2 py-1.5 text-amber-800 sm:px-3">{r.incoming}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </details>
        )
      })}
    </section>
  )
}
