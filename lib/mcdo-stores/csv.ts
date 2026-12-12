import { escapeCsvCell } from '@/lib/csv'
import type { McdoStore } from '@/app/dashboard/reports/securityassistant/mcdonalds/stores/types'

const COLUMNS: { key: keyof McdoStore; header: string }[] = [
  { key: 'store_code', header: 'store_code' },
  { key: 'store_name', header: 'store_name' },
  { key: 'region', header: 'region' },
  { key: 'pc', header: 'pc' },
  { key: 'agency', header: 'agency' },
  { key: 'rgm_name', header: 'rgm_name' },
  { key: 'rgm_contact', header: 'rgm_contact' },
  { key: 'rgm_email', header: 'rgm_email' },
  { key: 'om_name', header: 'om_name' },
  { key: 'om_phone', header: 'om_phone' },
  { key: 'om_email', header: 'om_email' },
  { key: 'oc_name', header: 'oc_name' },
  { key: 'oc_phone', header: 'oc_phone' },
  { key: 'oc_email', header: 'oc_email' },
  { key: 'sa_name', header: 'sa_name' },
  { key: 'closed_at', header: 'closed_at' },
]

export function csvCell(value: unknown): string {
  return escapeCsvCell(value)
}

export function buildStoresCsv(rows: McdoStore[]): string {
  const header = COLUMNS.map((c) => csvCell(c.header)).join(',')
  const body = rows.map((r) => COLUMNS.map((c) => csvCell(r[c.key])).join(',')).join('\n')
  return `${header}\n${body}\n`
}
