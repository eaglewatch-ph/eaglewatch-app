// lib/guard-guide/groups.ts
//
// Groups the sections a viewer may read by audience for the index and the topic sidebar. Pure and
// client-safe: only a TYPE comes from guard-guide.ts.
import type { Audience } from './guard-guide'

export interface GuideGroup<T> {
  audience: Audience
  /** null when the viewer sees one audience only: a single list, no headings. */
  heading: string | null
  caption: string | null
  items: T[]
}

const GROUPS: readonly { audience: Audience; heading: string; caption: string }[] = [
  { audience: 'guard', heading: 'For guards', caption: 'What every guard needs to know on duty.' },
  { audience: 'supervisor', heading: 'For supervisors & SAs', caption: 'Screening, reports and scheduling.' },
]

/**
 * `items` keep their order inside a group; groups come out guard first, then supervisor, and an empty
 * group is dropped. If only one group is left it carries no heading (a guard, or an admin previewing as one).
 */
export function groupByAudience<T extends { audience: Audience }>(items: readonly T[]): GuideGroup<T>[] {
  const groups = GROUPS.map((g) => ({
    audience: g.audience,
    heading: g.heading as string | null,
    caption: g.caption as string | null,
    items: items.filter((i) => i.audience === g.audience),
  })).filter((g) => g.items.length > 0)
  if (groups.length === 1) {
    groups[0].heading = null
    groups[0].caption = null
  }
  return groups
}
