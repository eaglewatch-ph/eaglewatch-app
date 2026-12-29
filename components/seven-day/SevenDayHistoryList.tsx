// A guard's 7th-day duty history across BOTH clients (the guard's Deviations page): one row per streak, every day with its client, site and status, and the
// "3+ streaks this month" chip. Read-only and hook-free, so the server page can render it. A failed load is an error line, never an empty list.
import { StatusChip } from '@/components/ui/status-chip'
import { PhtDate } from '@/components/datetime/PhtDate'
import { emptyTextFor } from '@/lib/deviations/load-error'
import { SEVEN_DAY_STATUS_LABELS, type SevenDayClientKind, type SevenDayGroup } from '@/lib/seven-day/types'
import { STATUS_TONE } from './helpers'
import { startUncertain } from '@/lib/seven-day/format-copy'

const CLIENT_LABEL: Record<SevenDayClientKind, string> = { mcdonalds: 'McDonalds', 'planet-sports': 'Planet Sports' }
const FATAL = { sources: [] as string[], fatal: true, timedOut: false, detail: null }

export function SevenDayHistoryList({ groups, totalGroups, loadFailed }: { groups: SevenDayGroup[]; totalGroups: number; loadFailed: boolean }) {
  const emptyText = emptyTextFor(loadFailed ? FATAL : null, 'No 7th-day duty days on record.')
  return (
    <section aria-label="7th-day duty" className="bg-card border border-border rounded-xl p-4 md:p-5 space-y-3">
      <h2 className="text-base font-semibold text-foreground">7th-day duty</h2>
      {(loadFailed || groups.length === 0) && <p role={loadFailed ? 'alert' : undefined} className="text-sm text-muted-foreground">{emptyText}</p>}
      {!loadFailed && groups.map((g) => (
        <div key={`${g.guard_id}:${g.streak_start}`} className="border-t border-border pt-2 first:border-t-0 first:pt-0">
          <div className="flex flex-wrap items-center gap-2 text-sm text-foreground">
            <span>Streak from <PhtDate ymd={g.streak_start} /></span>
            {startUncertain(g) && <StatusChip tone="neutral">Start uncertain</StatusChip>}
            {g.repeat_this_month >= 3 && <StatusChip tone="danger">3+ streaks this month</StatusChip>}
          </div>
          <ul className="mt-1 space-y-1">
            {g.days.map((d) => (
              <li key={d.id} className="flex flex-wrap items-center gap-2 text-sm">
                <PhtDate ymd={d.work_date} />
                <span className="text-muted-foreground">day {d.day_number}</span>
                <span className="text-muted-foreground">{CLIENT_LABEL[d.client_kind]}{d.detachment_name ? ` · ${d.detachment_name}` : ''}</span>
                <StatusChip tone={STATUS_TONE[d.status]}>{SEVEN_DAY_STATUS_LABELS[d.status]}</StatusChip>
                {d.overdue && <StatusChip tone="danger">Overdue</StatusChip>}
                {d.rejected && <StatusChip tone="danger">For discipline</StatusChip>}
              </li>
            ))}
          </ul>
        </div>
      ))}
      {!loadFailed && totalGroups > groups.length && <p className="text-xs text-muted-foreground">Showing the latest {groups.length} of {totalGroups} streaks.</p>}
    </section>
  )
}
