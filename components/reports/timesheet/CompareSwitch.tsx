'use client'

// The head SA and head office choose the stores that stay typed by hand, to compare with the page: those have no Copy.
import { setCompareStore } from '@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/write-actions'
import { Switch } from '@/components/ui/switch'
import type { FullView } from '@/lib/timesheet/view'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { PressError, usePress, type Paint } from './press'

export default function CompareSwitch({ view, onStore, onCompare }: {
  view: FullView
  onStore: Paint
  /** What the action answered, painted before the store is read again. */
  onCompare: (compare: boolean) => void
}) {
  const press = usePress(onStore)
  // An SA reads the sentence on the store's line; the switch is not theirs.
  if (!view.canWrite || (view.level !== 'head_sa' && view.level !== 'office')) return null
  return (
    <div className="space-y-1">
      <label className={cn(TAP_ALWAYS, 'flex items-center gap-2 text-sm')}>
        {/* tap-ok: the label around it is 44 px tall and presses it */}
        <Switch
          checked={view.compare}
          disabled={press.busy}
          onCheckedChange={(on) => void press.run('compare', () => setCompareStore(view.id, on), (data) => onCompare(data.compare))}
        />
        <span className="min-w-0 break-words">Typed by hand to compare (no Copy)</span>
      </label>
      <PressError error={press.error} />
    </div>
  )
}
