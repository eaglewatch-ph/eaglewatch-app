import type { GroupsSummary } from '@/lib/store-groups/grouping'
import { TAP_MD } from '@/lib/ui/tap-target'
import GroupJumpLink from './GroupJumpLink'

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** Groups strip at the top of Manpower (extra E5). Plain links — no client JS. */
export default function GroupsStrip({ summary, anchorSuffix }: { summary: GroupsSummary; anchorSuffix: '' | '-m' }) {
  if (summary.groups === 0) return null
  const parts = [
    plural(summary.groups, 'group', 'groups'),
    `${summary.unnamed} unnamed`,
    plural(summary.vacantRelievers, 'vacant reliever', 'vacant relievers'),
    ...(summary.hiddenGroups ? [`${summary.hiddenGroups} with no branches today`] : []),
  ]
  return (
    <nav aria-label="Groups" className="rounded-lg border bg-card p-2 space-y-2">
      <p className="text-xs font-semibold text-foreground">{parts.join(' · ')}</p>
      <ul className="flex flex-wrap gap-1">
        {summary.chips.map((c) => {
          const note = c.vacant ? ' — reliever vacant' : c.hidden ? ' — no branches need guards today' : ''
          return (
            <li key={c.storeGroup}>
              <GroupJumpLink
                saKey={c.saKey}
                href={`#group-${c.storeGroup}${anchorSuffix}`}
                aria-label={`${c.label} — ${c.saLabel}${note}`}
                title={`${c.saLabel}${note}`}
                className={`${TAP_MD} inline-flex items-center rounded-full border px-2.5 text-xs font-medium ${
                  c.vacant ? 'border-transparent bg-danger-bg text-danger-fg'
                  : c.hidden ? 'bg-card text-muted-foreground'
                  : 'bg-card text-link'}`}
              >
                {c.label}
              </GroupJumpLink>
            </li>
          )
        })}
      </ul>
    </nav>
  )
}

/** Shown instead of the strip when load_store_groups failed and the page fell back to
 *  ungrouped + read-only. Warning colours, like UnlinkedSlotsBanner. Server-rendered. */
export function GroupsUnavailableNotice() {
  return (
    <p role="status" className="rounded-lg border border-warning-border bg-warning-bg px-4 py-3 text-sm font-semibold text-warning-fg">
      Group data is unavailable right now — showing all branches in one list without groups, read-only.
    </p>
  )
}
