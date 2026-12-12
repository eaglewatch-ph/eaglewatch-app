'use client'
// app/dashboard/admin/deployment/expiring-files/missing/MissingByTypeExport.tsx
// Tiny client wrapper around ListExportMenu for the per-type coverage table
// in MissingDocsView.tsx (a server component). ColumnDef.field may be a
// function, which cannot cross the RSC boundary (CLAUDE.md) — so the columns
// live here, in a client module, fed the plain `byType` rows the server
// component already loaded (no new query, no server action).

import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import type { MissingByType } from '@/lib/employees/missing-docs'
import { coveragePct } from './coverage'

const columns: ColumnDef<MissingByType>[] = [
  { label: 'Document', field: 'label' },
  { label: 'Applicable', field: 'applicable' },
  { label: 'Missing', field: 'missing' },
  { label: 'Held', field: (r) => r.applicable - r.missing },
  {
    label: 'Coverage %',
    // Not-applicable types (applicable === 0) emit an empty cell, matching
    // the on-screen "N/A — no applicable employees" — a bare 0% would read
    // as a compliance failure instead of "nobody needs this document".
    field: (r) => (r.applicable === 0 ? '' : coveragePct(r.applicable, r.missing)),
  },
]

/** `rows` is already narrowed to the Documents selection; `filenameSuffix` (docSelectionFileSuffix) tells the file so. */
export default function MissingByTypeExport({ rows, filenameSuffix = '' }: { rows: MissingByType[]; filenameSuffix?: string }) {
  return (
    <ListExportMenu<MissingByType>
      label="Required-document coverage"
      csv={{
        filename: `missing-docs-by-type${filenameSuffix}`,
        columns,
        rows,
      }}
    />
  )
}
