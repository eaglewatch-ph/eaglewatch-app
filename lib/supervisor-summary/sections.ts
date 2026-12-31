// Client-safe: reads the summary's per-section links back out of a notification payload. Only local paths are ever linked.
export const DAILY_SUMMARY_KIND = 'portal.daily_summary'

/** The one "the summary is on" rule (the morning run, the inbox fold; the SQL sweeper's v_summary_on is its twin): a row
 *  left on default recipients sends no summary, so nothing may be held back for it. */
export const summaryIsOn = (row: { enabled?: boolean; route_via_registry?: boolean } | null | undefined): boolean =>
  row?.enabled === true && row.route_via_registry === true

export type SummarySection = { key: string; label: string; count: number; href: string; people?: string[] }

export function summarySections(payload: unknown): SummarySection[] {
  const list = (payload as { sections?: unknown } | null)?.sections
  if (!Array.isArray(list)) return []
  return list.filter((s): s is SummarySection =>
    !!s && typeof s.key === 'string' && typeof s.label === 'string' && typeof s.href === 'string' && /^\/(?![\/\\])/.test(s.href))
    // Rows stored before names were added carry none; anything but a list of strings is dropped, not rendered.
    .map(({ people, ...s }) => (Array.isArray(people) && people.every((p) => typeof p === 'string') ? { ...s, people } : s))
}
