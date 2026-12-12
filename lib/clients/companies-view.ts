// Companies list view logic (pure): search, group filter, "No Client ID" filter, sort and the CSV columns.
// Client-side over the ~91 loaded rows (spec §4.2); no server round trip.
import type { Client } from '@/types/master-lists'
import type { ColumnDef } from '@/lib/dashboard/csv-export'

export type CompaniesFilter = { q: string; groupId: string | 'none' | ''; missingOnly: boolean } // groupId: '' all | 'none' | uuid
export type CompaniesSort = 'name' | 'client_number'

export function filterCompanies(rows: Client[], f: CompaniesFilter, groupNames: Record<string, string>): Client[] {
  const q = f.q.trim().toLowerCase()
  const digits = /^\d+$/.test(q)
  return rows.filter((r) => {
    if (f.missingOnly && r.client_number != null) return false
    if (f.groupId === 'none' && r.client_group_id) return false
    if (f.groupId && f.groupId !== 'none' && r.client_group_id !== f.groupId) return false
    if (!q) return true
    if (digits && r.client_number != null && String(r.client_number).startsWith(q)) return true
    if (r.name.toLowerCase().includes(q)) return true
    const g = r.client_group_id ? groupNames[r.client_group_id] : undefined
    return !!g && g.toLowerCase().includes(q)
  })
}

/** 'name' returns the rows unchanged: page.tsx already orders by name. */
export function sortCompanies(rows: Client[], sort: CompaniesSort): Client[] {
  if (sort === 'name') return rows
  return [...rows].sort((a, b) => {
    if (a.client_number == null && b.client_number == null) return a.name.localeCompare(b.name)
    if (a.client_number == null) return 1
    if (b.client_number == null) return -1
    return a.client_number - b.client_number || a.name.localeCompare(b.name)
  })
}

export const missingClientIdCount = (rows: Client[]) => rows.filter((r) => r.client_number == null).length

export type CompanyCsvRow = Client & { group_name: string; detachments: number }
export const companiesCsvColumns: ColumnDef<CompanyCsvRow>[] = [
  { label: 'Client ID', field: (r) => (r.client_number == null ? '' : String(r.client_number)) },
  { label: 'Client Name', field: 'name' },
  { label: 'Group', field: 'group_name' },
  { label: 'DMC', field: (r) => (r.is_dmc_enabled ? 'Yes' : 'No') },
  { label: 'Detachments', field: (r) => String(r.detachments) },
]
