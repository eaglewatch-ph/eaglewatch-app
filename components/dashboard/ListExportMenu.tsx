'use client'
// components/dashboard/ListExportMenu.tsx
// Download dropdown for full-page list views + Activity view-all + anomaly
// drill-downs. Offers "Download CSV" always; adds "Download PDF" when a
// pdfHref is provided, and renders each `pdfLinks` entry (multiple named
// PDF variants) as its own item. Reuses CardMenu so styling stays
// consistent with the existing card-level export pattern.
//
// CSV rows can be provided two ways:
//   - rows:      eager array (small lists where pre-loading is cheap)
//   - fetchRows: on-demand server action, invoked on click — fetches ALL
//                matching rows without shipping them in the page payload.
//                May return `{ rows, truncated }` instead: a capped read says so, and
//                the menu then toasts `truncatedNote` after the download.
// Prefer fetchRows for large lists so rows aren't serialized on every render.

import { useState } from 'react'
import { toast } from 'sonner'
import { CardMenu } from './CardMenu'
import { downloadCSV, type ColumnDef } from '@/lib/dashboard/csv-export'
import { actionFailureText } from '@/lib/ui/failure-text'

/** A CSV read: the rows, or `{ rows, truncated }` when the read was capped. */
type CsvLoad<T> = T[] | { rows: T[]; truncated: boolean }

type Props<T> = {
  /** Visible title of the list this menu belongs to (names the ⋯ trigger). */
  label: string
  csv: {
    filename: string
    columns: ColumnDef<T>[]
    rows?: T[]
    fetchRows?: () => Promise<CsvLoad<T>>
    /** Menu item text (default 'Download CSV') — name the scope when it
     *  differs from the list, e.g. "Download CSV (active sites)". */
    itemLabel?: string
    /** Shown after the download when `fetchRows` reports a capped read. */
    truncatedNote?: string
  }
  /** Extra named CSV variants (same columns, own rows). Additive — existing
   *  callers are unchanged. */
  csvVariants?: { label: string; filename?: string; fetchRows: () => Promise<CsvLoad<T>>; truncatedNote?: string }[]
  pdfHref?: string
  /** Multiple named PDF variants (e.g. Client vs Internal). Additive —
   *  existing single-pdfHref callers are unchanged. Each opens in a new tab. */
  pdfLinks?: { label: string; href: string }[]
  /** Named Excel downloads (an attachment route). Opens like a PDF link, so a refused request never navigates the app away. */
  excelLinks?: { label: string; href: string }[]
  /** Show an outlined text button with this word instead of the ⋯ (page-heading slots). Omitted = the ⋯ trigger, unchanged. */
  triggerLabel?: string
}

export function ListExportMenu<T>({ label, csv, csvVariants, pdfHref, pdfLinks, excelLinks, triggerLabel }: Props<T>) {
  // Which CSV item is preparing (-1 = none). Only that item reads "Preparing
  // CSV…", so variant labels stay distinct (CardMenu keys items by label).
  const [busyIdx, setBusyIdx] = useState(-1)
  const busy = busyIdx !== -1

  async function exportCsv(idx: number, load: () => Promise<CsvLoad<T>>, filename: string, truncatedNote?: string) {
    if (busy) return
    try {
      setBusyIdx(idx)
      const fetched = await load()
      const rows = Array.isArray(fetched) ? fetched : fetched.rows
      downloadCSV(filename, rows, csv.columns)
      if (!Array.isArray(fetched) && fetched.truncated) toast.warning(truncatedNote ?? 'Export was capped.')
    } catch (err) {
      alert(actionFailureText(err, 'Could not prepare the export. Please try again.'))
    } finally {
      setBusyIdx(-1)
    }
  }

  const items = [
    {
      label: busyIdx === 0 ? 'Preparing CSV…' : (csv.itemLabel ?? 'Download CSV'),
      icon: '⬇',
      onClick: () => exportCsv(0, async () => csv.rows ?? (csv.fetchRows ? await csv.fetchRows() : []), csv.filename, csv.truncatedNote),
    },
    ...(csvVariants ?? []).map((v, i) => ({
      label: busyIdx === i + 1 ? 'Preparing CSV…' : v.label,
      icon: '⬇',
      onClick: () => exportCsv(i + 1, v.fetchRows, v.filename ?? csv.filename, v.truncatedNote),
    })),
    ...(pdfHref
      ? [
          {
            label: 'Download PDF',
            icon: '📄',
            onClick: () => { window.open(pdfHref, '_blank') },
          },
        ]
      : []),
    ...(pdfLinks ?? []).map((l) => ({
      label: l.label,
      icon: '📄',
      onClick: () => { window.open(l.href, '_blank') },
    })),
    ...(excelLinks ?? []).map((l) => ({
      label: l.label,
      icon: '📊',
      onClick: () => { window.open(l.href, '_blank') },
    })),
  ]

  return <CardMenu label={label} items={items} triggerLabel={triggerLabel} />
}
