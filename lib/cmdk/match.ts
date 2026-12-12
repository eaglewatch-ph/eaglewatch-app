// lib/cmdk/match.ts
//
// Client-side page matching for Cmd-K. Kept apart from ./pages so the client
// bundle doesn't carry the whole nav config.

import type { PaletteCommand, PalettePage } from './types'

/** Case-insensitive match on the label, the group ("deployment" lists the
 *  whole group; "manhour dar" reads group-then-label) or any keyword. */
export function pageMatches(page: PalettePage, input: string): boolean {
  const q = input.trim().toLowerCase()
  if (q.length === 0) return true
  const label = page.label.toLowerCase()
  const group = page.group?.toLowerCase()
  return (
    label.includes(q) ||
    (group !== undefined && (group.includes(q) || `${group} ${label}`.includes(q))) ||
    (page.keywords ?? []).some((k) => k.includes(q))
  )
}

/** Case-insensitive label match for ">" command mode. Commands carry no
 *  keywords, so the label is all there is to match. */
export function commandMatches(command: Pick<PaletteCommand, 'label'>, input: string): boolean {
  const q = input.trim().toLowerCase()
  if (q.length === 0) return true
  return command.label.toLowerCase().includes(q)
}

/** The group shown beside a result — omitted when the label already starts
 *  with it ("Manhour Overview" needs no "Manhour" tag). */
export function pageMeta(page: PalettePage): string | undefined {
  if (!page.group) return undefined
  return page.label.toLowerCase().startsWith(page.group.toLowerCase()) ? undefined : page.group
}
