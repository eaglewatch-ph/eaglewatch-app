// lib/uir-stats/sections.ts
// One dedicated section per theme (spec §7 table). Order here is page order.
export const SECTION_IDS = ['volume', 'types', 'where', 'when', 'report-quality', 'pipeline', 'people', 'report', 'dq'] as const
export type SectionId = (typeof SECTION_IDS)[number]
export const INTERNAL_SECTIONS: SectionId[] = ['pipeline', 'people', 'dq']
export const SECTION_LABEL: Record<SectionId, string> = {
  volume: 'Volume and trend', types: 'Incident types and criticality', where: 'Where', when: 'When',
  'report-quality': 'Report quality', pipeline: 'Review pipeline', people: 'People', report: 'Client report', dq: 'Data quality',
}
const KEY = 'uir-stats.sections'

type StorageLike = { getItem(k: string): string | null; setItem(k: string, v: string): void }

export function defaultOpenSections(isAdmin: boolean): Set<SectionId> {
  return new Set(SECTION_IDS.filter((id) => isAdmin || !INTERNAL_SECTIONS.includes(id)))
}

export function readOpenSections(isAdmin: boolean, storage?: StorageLike): Set<SectionId> {
  try {
    const ls = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined)
    const raw = ls?.getItem(KEY)
    if (!raw) return defaultOpenSections(isAdmin)
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return defaultOpenSections(isAdmin)
    return new Set(arr.filter((x): x is SectionId => (SECTION_IDS as readonly string[]).includes(x)))
  } catch {
    return defaultOpenSections(isAdmin)
  }
}

export function writeOpenSections(open: Set<SectionId>, storage?: StorageLike): void {
  try {
    const ls = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined)
    ls?.setItem(KEY, JSON.stringify(Array.from(open)))
  } catch { /* storage unavailable: state stays in memory for this visit */ }
}
