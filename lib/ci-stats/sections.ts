// One dedicated section per theme (spec §7 table). Order here is page order.
export const SECTION_IDS = ['now', 'volume', 'types', 'ratings', 'cctv', 'resolution', 'where', 'when', 'quality', 'people', 'report', 'dq'] as const
export type SectionId = (typeof SECTION_IDS)[number]
export const INTERNAL_SECTIONS: SectionId[] = ['now', 'people', 'dq']
export const SECTION_LABEL: Record<SectionId, string> = {
  now: 'Right now', volume: 'Volume and trend', types: 'Incident types and criticality', ratings: 'Ratings', cctv: 'Police CCTV',
  resolution: 'Resolution and report delivery', where: 'Where', when: 'When', quality: 'Report quality', people: 'People and effort', report: 'Client report', dq: 'Data quality',
}
export const SECTION_HINT: Record<SectionId, string> = {
  now: "Today's case board. Every case has an owner from the moment it is filed.",
  volume: 'How many, period by period, and how that compares with the previous period.',
  types: 'What was filed and how serious it was rated. Every card here goes to the client.',
  ratings: 'The three 1–10 scales: criticality, agency response, guard controllability.',
  cctv: 'Requests to the police for CCTV recordings and how far each hand-over got.',
  resolution: 'How long a case stays open, and how quickly the client hears about it.',
  where: 'Area → city → site, plus the McDonald’s cuts (region and PC).',
  when: 'Time of day and day of week.',
  quality: 'How complete the reports are when they arrive.',
  people: 'Who files, who resolves, and the hours claimed.',
  report: 'What the client report contains and how it is delivered.',
  dq: 'Gaps in the data behind this view, each linked to the rows to fix.',
}
const KEY = 'ci-stats.sections'
type StorageLike = { getItem(k: string): string | null; setItem(k: string, v: string): void }

/** Client sections open for everyone; internal ones for admins; Right now open for everyone on first visit (spec §7). */
export function defaultOpenSections(isAdmin: boolean): Set<SectionId> {
  return new Set(SECTION_IDS.filter((id) => id === 'now' || isAdmin || !INTERNAL_SECTIONS.includes(id)))
}
export function readOpenSections(isAdmin: boolean, storage?: StorageLike): Set<SectionId> {
  try {
    const ls = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined)
    const raw = ls?.getItem(KEY)
    if (!raw) return defaultOpenSections(isAdmin)
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return defaultOpenSections(isAdmin)
    return new Set(arr.filter((x): x is SectionId => (SECTION_IDS as readonly string[]).includes(x)))
  } catch { return defaultOpenSections(isAdmin) }
}
export function writeOpenSections(open: Set<SectionId>, storage?: StorageLike): void {
  try { (storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined))?.setItem(KEY, JSON.stringify(Array.from(open))) } catch { /* in-memory only this visit */ }
}
