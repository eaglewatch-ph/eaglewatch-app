// lib/settings/nav-open-groups.ts
// Client-safe. The sidebar groups a person keeps open, saved on their
// user_preferences row (nav_open_groups) so the server renders them open on
// every device with no flash. NULL = never customised: only the group holding
// the current page opens.
import { NAV_SECTIONS, isGroup } from '@/lib/nav/admin-nav'

/** Every sidebar group label, in nav order. */
export const NAV_GROUP_LABELS: readonly string[] = NAV_SECTIONS.flatMap((s) =>
  s.entries.filter(isGroup).map((g) => g.label),
)

/** Group labels that were renamed: a saved old label opens the renamed group, so nobody loses their open/closed state. */
const RENAMED_GROUP_LABELS: Record<string, string> = { Maps: 'Map Tools' }

/** Known group labels only (a renamed group's old label counts as its new one), deduped, in nav order; null for a non-array. */
export function sanitizeNavOpenGroups(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null
  const want = new Set(v.filter((x): x is string => typeof x === 'string').map((x) => RENAMED_GROUP_LABELS[x] ?? x))
  return NAV_GROUP_LABELS.filter((label) => want.has(label))
}
