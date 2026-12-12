'use client'
// components/dashboard/CardExportMenu.tsx
// Server→Client boundary wrapper: CardShell accepts menuSlot as ReactNode
// (a Server Component prop), so this client component bridges the gap —
// it receives data as plain serialisable values and calls downloadCSV in
// the browser. Import this from card files to get "Export CSV" in the menu.

import { CardMenu } from './CardMenu'
import { downloadCSV, type ColumnDef } from '@/lib/dashboard/csv-export'

type Props<T> = {
  /** Visible title of the card this menu belongs to (names the ⋯ trigger). */
  label: string
  filename: string
  rows: T[]
  columns: ColumnDef<T>[]
}

export function CardExportMenu<T>({ label, filename, rows, columns }: Props<T>) {
  return (
    <CardMenu
      label={label}
      items={[{
        label: 'Export CSV',
        icon: '⬇',
        onClick: () => downloadCSV(filename, rows, columns),
      }]}
    />
  )
}
