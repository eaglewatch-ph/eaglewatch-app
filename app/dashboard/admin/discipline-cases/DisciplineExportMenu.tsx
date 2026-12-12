'use client'
// app/dashboard/admin/discipline-cases/DisciplineExportMenu.tsx
// Export dropdown for the Discipline Cases workbench. Offers CSV + PDF in two
// scopes:
//   - "Current view"  → respects the on-screen filters (tab/q/status/source/det/sup),
//                        read live from the address bar at click time. CaseExplorer
//                        mirrors its filter state into the URL via replaceState, so the
//                        URL is the single source of truth for "what the user sees".
//   - "All in window" → every case in the selected months window (the legacy export).
//
// CSV rows come from the `exportDisciplineRows` server action (passed in as a prop so
// it can be invoked with the live params); PDF opens the nodejs export-pdf route, which
// re-applies the same scope + filters server-side.

import { useState } from 'react'
import { toast } from 'sonner'
import { CardMenu } from '@/components/dashboard/CardMenu'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { downloadCSV, type ColumnDef } from '@/lib/dashboard/csv-export'
import type { DisciplineExportRow, DisciplineExportResult, ExportScope } from './export-loader'
import { actionFailureText } from '@/lib/ui/failure-text'

// The workbench filter keys CaseExplorer owns in the URL (mirrors WORKBENCH_URL_KEYS).
// `sort` is display-only and intentionally NOT exported (it doesn't change the rows).
const WORKBENCH_KEYS = ['tab', 'q', 'status', 'source', 'det', 'sup'] as const

type Props = {
  /** Visible title of the page/list this menu belongs to (names the ⋯ trigger). */
  label: string
  columns: ColumnDef<DisciplineExportRow>[]
  /** Base filename (no extension / date). */
  filename: string
  /** PHT date string (YYYY-MM-DD) for the filename suffix. */
  today: string
  /** The active months window (fallback when the URL has no `months`). */
  months: number
  /** Server action that loads the rows + a truncation flag for a given scope. */
  exportAction: (searchParams: Record<string, string | undefined>, scope: ExportScope) => Promise<DisciplineExportResult>
}

const PDF_ROUTE = '/dashboard/admin/discipline-cases/export-pdf'

export function DisciplineExportMenu({ label, columns, filename, today, months, exportAction }: Props) {
  // Two states, not one: `busy` is the re-entry lock for the CSV items from the click until the export
  // is finished OR (when the server hit its row cap) until the user decides; `pendingExport` holds the
  // fetched partial rows while the "download anyway?" dialog is open. The dialog itself is never
  // `pending` — Confirm, Cancel and Escape must all work while `busy` is still set.
  const [busy, setBusy] = useState<ExportScope | null>(null)
  const [pendingExport, setPendingExport] = useState<{ rows: DisciplineExportRow[]; scope: ExportScope } | null>(null)

  /** Live workbench params from the address bar (CaseExplorer keeps it current). */
  function liveParams(): Record<string, string | undefined> {
    const sp = new URLSearchParams(window.location.search)
    const out: Record<string, string | undefined> = { months: sp.get('months') ?? String(months) }
    for (const k of WORKBENCH_KEYS) {
      const v = sp.get(k)
      if (v) out[k] = v
    }
    return out
  }

  /** The one place both states are released (a finished export, Confirm, Cancel/Escape). */
  function release() {
    setPendingExport(null)
    setBusy(null)
  }

  function download(rows: DisciplineExportRow[], scope: ExportScope) {
    const suffix = scope === 'current' ? '-filtered' : ''
    downloadCSV(`${filename}${suffix}-${today}.csv`, rows, columns)
  }

  async function exportCsv(scope: ExportScope) {
    if (busy) return
    let held = false
    try {
      setBusy(scope)
      const params = scope === 'current' ? liveParams() : { months: String(months) }
      const { rows, truncated } = await exportAction(params, scope)
      // Honesty: the underlying queries cap each source at 5,000 rows. If that cap
      // was hit, warn before downloading so a big export can't quietly drop cases.
      if (truncated) {
        setPendingExport({ rows, scope })
        held = true // the dialog decides; `busy` stays set until it does
        return
      }
      download(rows, scope)
    } catch (e) {
      if (isNextRedirect(e)) return // navigation in progress — no toast
      toast.error(actionFailureText(e, 'Could not prepare the export. Please try again.'))
    } finally {
      if (!held) release()
    }
  }

  function confirmPartial() {
    const p = pendingExport
    if (!p) return
    try {
      download(p.rows, p.scope)
    } catch (err) {
      toast.error(actionFailureText(err, 'Could not prepare the export. Please try again.'))
    } finally {
      release()
    }
  }

  function openPdf(scope: ExportScope) {
    const p = new URLSearchParams()
    const sp = new URLSearchParams(window.location.search)
    const m = sp.get('months') ?? String(months)
    if (m && m !== '12') p.set('months', m) // omit the default window, matching the page link
    if (scope === 'current') {
      p.set('scope', 'current')
      for (const k of WORKBENCH_KEYS) {
        const v = sp.get(k)
        if (v) p.set(k, v)
      }
    }
    const qs = p.toString()
    window.open(`${PDF_ROUTE}${qs ? `?${qs}` : ''}`, '_blank')
  }

  const items = [
    { icon: '⬇', label: busy === 'current' ? 'Preparing CSV…' : 'CSV — current view', onClick: () => exportCsv('current') },
    { icon: '📄', label: 'PDF — current view', onClick: () => openPdf('current') },
    { icon: '⬇', label: busy === 'all' ? 'Preparing CSV…' : 'CSV — all in window', onClick: () => exportCsv('all') },
    { icon: '📄', label: 'PDF — all in window', onClick: () => openPdf('all') },
  ]

  return (
    <>
      <CardMenu label={label} items={items} />
      {/* Outside the menu content so it survives the menu closing. */}
      <ConfirmActionDialog
        open={pendingExport !== null}
        onOpenChange={(o) => { if (!o) release() }}
        title="Download the partial CSV anyway?"
        description="This export reached the 5,000-rows-per-type cap, so the oldest cases in the window are not included."
        confirmLabel="Export anyway"
        onConfirm={confirmPartial}
      />
    </>
  )
}
