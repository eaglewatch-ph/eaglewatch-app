// CSV for the Reconcile page's "Export CSV": every list (to reconcile, linked, intentionally unlinked,
// Eaglewatch stores unlinked), unfiltered, with status and guard columns. Pure.
import { escapeCsvCell } from '@/lib/csv'
import { statusPill, linkedFlag, LINKED_FLAG_LABELS } from '@/lib/mcdo-stores/reconcile-view'
import { needsSoundoffLookback, LAST_SOUNDOFF_WINDOW_DAYS, type GuardCoverage } from '@/lib/mcdo-stores/coverage'
import { phtDateOf } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import {
  CLASSIFICATION_LABELS,
  type ReconRow, type LinkedRow, type ClassifiedRow, type StoreLite,
} from '@/app/dashboard/reports/securityassistant/mcdonalds/stores/reconcile/types'

export const RECONCILE_CSV_HEADER = [
  'list', 'detachment_or_store', 'detail', 'detachment_status', 'store_code', 'store_status',
  'note', 'guards_posted', 'on_shift_now', 'last_soundoff', 'guards_as_of',
] as const

// `asOf` = the server instant the guard figures were read at (PHT text), so a saved export says how fresh "on shift now" is.
function guardCells(status: string, c: GuardCoverage, asOf: string): string[] {
  const at = formatPhtDateTime(asOf, 'medium')
  if (c.unavailable) return ['unavailable', 'unavailable', '', at]
  const last = c.onShift > 0 ? '' : c.lastSoundoffDate
    ?? (needsSoundoffLookback(status, c) ? `none in ${LAST_SOUNDOFF_WINDOW_DAYS} days` : '')
  return [String(c.posted), String(c.onShift), last, at]
}

export function buildReconcileCsv(
  queue: ReconRow[], linked: LinkedRow[], classified: ClassifiedRow[], storesUnlinked: StoreLite[], asOf: string,
): string {
  const lines: string[][] = [[...RECONCILE_CSV_HEADER]]
  const place = (d: { city: string | null; area: string | null }) => [d.city, d.area].filter(Boolean).join(' / ')
  for (const r of queue) {
    lines.push(['to_reconcile', r.detachment.name, place(r.detachment), statusPill(r.detachment.status).label, '', '', 'No store linked', ...guardCells(r.detachment.status, r.coverage, asOf)])
  }
  for (const r of linked) {
    const { flag } = linkedFlag(r)
    lines.push([
      'linked', r.detachment.name, place(r.detachment), statusPill(r.detachment.status).label, r.store.store_code,
      r.store.closed_at ? `Closed ${phtDateOf(r.store.closed_at)}` : 'Open', flag ? LINKED_FLAG_LABELS[flag] : '',
      ...guardCells(r.detachment.status, r.coverage, asOf),
    ])
  }
  for (const c of classified) {
    lines.push([
      'intentionally_unlinked', c.detachment.name, c.note ?? '', statusPill(c.detachment.status).label, '', '',
      CLASSIFICATION_LABELS[c.classification], ...guardCells(c.detachment.status, c.coverage, asOf),
    ])
  }
  for (const s of storesUnlinked) {
    lines.push(['eaglewatch_store_unlinked', s.store_name, [s.region, s.pc].filter(Boolean).join(' / '), '', s.store_code, 'Open', '', '', '', '', ''])
  }
  return lines.map((l) => l.map(escapeCsvCell).join(',')).join('\n')
}
