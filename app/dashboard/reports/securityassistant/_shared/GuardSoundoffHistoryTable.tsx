'use client'

import MiniIncidentTable, { type MiniColumn } from '@/components/reports/MiniIncidentTable'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { GuardHistoryList } from './useGuardSoundoffHistory'

const LABELS = { missed: 'Missed', incorrect: 'Incorrect' } as const

/** One of the two sound-off history tables under a rating. "None" and the count are shown only for a list that was looked up and loaded. */
export default function GuardSoundoffHistoryTable<T>({
  kind,
  list,
  columns,
  onRetry,
}: {
  kind: keyof typeof LABELS
  list: GuardHistoryList<T>
  columns: MiniColumn<T>[]
  onRetry: () => void
}) {
  let emptyMessage: React.ReactNode = `No ${kind} sound-offs in the last 30 days.`
  if (list.noGuard) emptyMessage = `Pick a guard from the list to see their ${kind} sound-offs.`
  else if (list.loading) emptyMessage = 'Loading…'
  else if (list.failure) {
    emptyMessage = (
      <span className="text-warning-fg">
        {list.failure}{' '}
        <button type="button" onClick={onRetry} className={cn(TAP_MD, 'inline-flex items-center font-medium text-link underline')}>
          Try again
        </button>
      </span>
    )
  }

  return (
    <MiniIncidentTable
      caption={list.loading ? `Loading ${kind} sound-offs…` : `${LABELS[kind]} sound-offs (last 30 days)`}
      hideCount={list.noGuard || list.loading || list.failure !== null}
      rows={list.rows}
      columns={columns}
      emptyMessage={emptyMessage}
    />
  )
}
