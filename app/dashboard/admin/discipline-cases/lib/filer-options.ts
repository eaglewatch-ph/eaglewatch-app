import type { SearchableOption } from '@/components/SearchableSelect'
import type { DeviationCaseRow, RbtdCaseRow } from './types'

/**
 * Build the option list for the "Filed by" filter typeahead from the loaded
 * row windows. Unions the deviation filers (`filedById`/`filedByName`) and the
 * RBTD submitters (`submittedById`/`submittedByName`), dedups by profile id,
 * tallies a per-filer case count (shown right-aligned in the dropdown), and
 * sorts alphabetically. Rows with no filer id are skipped. A leading
 * "All filers" clear-option is always first.
 */
export function buildFilerOptions(
  deviationRows: Pick<DeviationCaseRow, 'filedById' | 'filedByName'>[],
  rbtdRows: Pick<RbtdCaseRow, 'submittedById' | 'submittedByName'>[],
): SearchableOption[] {
  const byId = new Map<string, { name: string; count: number }>()
  const add = (id: string | null, name: string | null) => {
    if (!id) return
    const existing = byId.get(id)
    if (existing) {
      existing.count++
      // Prefer a resolved name if an earlier row only had the id.
      if (name && existing.name === '—') existing.name = name
    } else {
      byId.set(id, { name: name ?? '—', count: 1 })
    }
  }
  for (const r of deviationRows) add(r.filedById, r.filedByName)
  for (const r of rbtdRows) add(r.submittedById, r.submittedByName)

  const options = [...byId.entries()]
    .map(([value, { name, count }]) => ({ value, label: name, count }))
    .sort((a, b) => a.label.localeCompare(b.label, 'en-PH'))

  return [{ value: '', label: 'All filers' }, ...options]
}
