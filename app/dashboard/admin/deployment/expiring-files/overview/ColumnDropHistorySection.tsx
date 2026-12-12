// app/dashboard/admin/deployment/expiring-files/overview/ColumnDropHistorySection.tsx
// Server component (no 'use client') — how often each optional 201 column
// actually arrives, across the recent committed imports.
//
// FreshnessNote directly above says which columns are behind RIGHT NOW. This
// says whether that is a one-off or a pattern, which is the difference between
// "chase this export" and "the export template is wrong". It is the number to
// quote at HR: "APE has been missing from 4 of the last 6" ends an argument
// that "APE is 7 days behind" only starts.
//
// Renders nothing when no column has ever been dropped in the window — the
// clean state is already said by FreshnessNote's grey chips, and an empty
// "drop history" block reads like a broken widget.

import { computeColumnDropHistory, type ColumnHistoryBatch } from '@/lib/doc201/column-history'
import {
  chipDateLabel,
  dropRateLabel,
  dropRunLabel,
  historyWindowNote,
} from '@/lib/doc201/freshness-labels'
import { fileDateLabel } from '@/lib/doc201/pdf/format'
import SectionCard from './SectionCard'

export default function ColumnDropHistorySection({
  batches,
  today,
}: {
  /** Committed batches NEWEST FIRST — the same list the rest of the Overview
   *  already holds, so this block costs no extra query. */
  batches: ColumnHistoryBatch[]
  /** PHT today, for the chip year rule. */
  today: string
}) {
  const history = computeColumnDropHistory(batches)
  if (history.columns.length === 0) return null

  return (
    <SectionCard
      title="Columns missing from recent imports"
      description={<p>{historyWindowNote(history.considered, history.unrecorded)}</p>}
    >
      <ul className="mt-3 space-y-2.5">
        {history.columns.map((c) => {
          // marks arrive newest-first; the strip reads oldest → newest so it
          // runs the same direction as the backlog sparkline on this page.
          const strip = [...c.marks].reverse()
          return (
            <li key={c.key} className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="min-w-[5rem] text-xs font-medium text-foreground">{c.label}</span>

              <span
                className={`rounded-full px-2 py-0.5 text-xs font-semibold tabular-nums ${
                  c.currentRun > 0
                    ? 'bg-warning-bg text-warning-fg'
                    : 'bg-muted text-muted-foreground'
                }`}
              >
                {dropRateLabel(c)}
              </span>

              <span className="flex items-center gap-1" aria-hidden="true">
                {strip.map((m, i) => (
                  <span
                    key={`${m.importDate}-${i}`}
                    title={`${fileDateLabel(m.fileDate ?? m.importDate)} — ${m.dropped ? 'column missing' : 'column arrived'}`}
                    className={`h-2.5 w-2.5 rounded-full ${
                      m.dropped ? 'bg-warning-icon' : 'bg-success-solid'
                    }`}
                  />
                ))}
              </span>

              {/* The dots are decorative; this carries the same reading for a
                  screen reader, and the dates make it checkable. */}
              <span className="sr-only">
                {strip
                  .map(
                    (m) =>
                      `${chipDateLabel(m.fileDate ?? m.importDate, today)}: ${m.dropped ? 'missing' : 'arrived'}`,
                  )
                  .join(', ')}
              </span>

              <span className={`text-xs ${c.currentRun > 0 ? 'text-warning-fg' : 'text-muted-foreground'}`}>
                {dropRunLabel(c)}
              </span>
            </li>
          )
        })}
      </ul>

      <p className="mt-3 text-xs text-muted-foreground">
        A dropped column is not fixed by re-importing — the column has to be restored in
        HR&apos;s export template before the next export.
      </p>
    </SectionCard>
  )
}
