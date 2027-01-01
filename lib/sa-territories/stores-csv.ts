// The two store-list CSVs, shared by the Dashboards and Territories so their headers and values cannot drift apart. Pure and
// client-safe. Formula escaping stays in lib/csv.ts (`toCsv`), which every caller goes through.

import type { CsvColumn } from '@/lib/csv'
import { AUTH_LABELS } from '@/lib/store-shifts/auth-labels'
import type { StoreRollup } from '@/lib/store-shifts/manpower-rollup'
import { PHONES_UNAVAILABLE_TEXT } from '@/lib/store-shifts/store-print-text'
import type { TerritoryClientKey } from './clients'

export const STORES_CSV_FILENAMES: Record<TerritoryClientKey, string> = {
  mcdo: 'mcdonalds-store-shifts.csv',
  planet_sports: 'planet-sports-store-shifts.csv',
}

export const PS_BASIS_LABEL: Record<StoreRollup['basis'], string> = { window: 'Window', idof: 'IDOF', none: 'No data' }

// Each report's own reliever number format (they differ slightly).
const mcdoNum = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0$/, ''))
const psNum = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, ''))

export const MCDO_STORE_CSV_COLUMNS: CsvColumn<StoreRollup>[] = [
  { header: 'Store', accessor: (s) => s.name },
  { header: 'City', accessor: (s) => s.city ?? '' },
  { header: 'Region', accessor: (s) => s.region },
  { header: 'SA', accessor: (s) => s.saRefs.map((r) => r.name).join(', ') },
  { header: 'Franchise', accessor: (s) => s.franchiseOwner ?? '' },
  { header: 'Day hrs', accessor: (s) => (s.dayHours != null ? s.dayHours : '') },
  { header: 'Day window', accessor: (s) => s.dayWindow ?? '' },
  { header: 'Night hrs', accessor: (s) => (s.nightHours != null ? s.nightHours : '') },
  { header: 'Night window', accessor: (s) => s.nightWindow ?? '' },
  { header: AUTH_LABELS.authorizedTodayCsv, accessor: (s) => s.authDayToday + s.authNightToday },
  { header: 'Reliever ratio', accessor: (s) => s.relieverRatio ?? '' },
  { header: 'Net relievers', accessor: (s) => mcdoNum(s.netRelieverTotal) },
  { header: 'Guards filled', accessor: (s) => s.slotsFilled },
  { header: 'Guards required', accessor: (s) => s.slotsTotal },
]

export function psStoreCsvColumns(phonesUnavailable: boolean): CsvColumn<StoreRollup>[] {
  return [
    { header: 'Store', accessor: (s) => s.name },
    { header: 'Brand', accessor: (s) => s.brand ?? 'Other' },
    { header: 'Area', accessor: (s) => s.region },
    { header: 'SA', accessor: (s) => s.saRefs.map((r) => r.name).join(', ') },
    { header: 'City', accessor: (s) => s.city ?? '' },
    { header: 'Guard', accessor: (s) => s.guards[0]?.name ?? '' },
    // A failed phone read must not export as a blank "no phone on file" column.
    { header: 'Guard phone', accessor: (s) => s.guards[0]?.phone ?? (phonesUnavailable && s.slotsTotal > 0 ? PHONES_UNAVAILABLE_TEXT : '') },
    { header: AUTH_LABELS.authorizedTodayCsv, accessor: (s) => s.authDayToday + s.authNightToday },
    { header: 'Basis', accessor: (s) => PS_BASIS_LABEL[s.basis] },
    { header: 'Reliever ratio', accessor: (s) => s.relieverRatio ?? '' },
    { header: 'Net relievers', accessor: (s) => psNum(s.netRelieverTotal) },
    { header: 'Guards filled', accessor: (s) => s.slotsFilled },
    { header: 'Guards required', accessor: (s) => s.slotsTotal },
  ]
}
