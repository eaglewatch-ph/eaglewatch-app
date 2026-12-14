// app/dashboard/admin/human-resources/employees/[id]/_shared/RecordTable.tsx
'use client'

// The shared table of the profile's record tabs: phone list cards, a table from md up. Rows are plain data and the columns are built
// by the (client) table file of each tab, so no function crosses the server-to-client boundary.

import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { PhtDate } from '@/components/datetime/PhtDate'
import { cn } from '@/lib/utils'

/** A calendar day (a `date` column) as PHT text, an em dash when empty. */
export const day = (d: string | null) => (d ? <PhtDate ymd={d} /> : '—')

export default function RecordTable<TRow extends { id: string }>({ columns, rows }: { columns: RTColumn<TRow>[]; rows: TRow[] }) {
  // ResponsiveTable's thead is uppercase; headers here are sentence case, so every column opts out through thClassName.
  const sentenceCase = columns.map((c) => ({ ...c, thClassName: cn('normal-case tracking-normal', c.thClassName) }))
  return <ResponsiveTable columns={sentenceCase} rows={rows} rowKey={(r) => r.id} cardVariant="list" />
}
