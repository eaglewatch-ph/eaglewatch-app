// app/dashboard/admin/deployment/expiring-files/DetachmentSelectionBar.tsx
'use client'

// The action bar of the per-detachment tables' multi-select: "N selected · PDF — one list · PDF — page per store · Excel · Clear". It appears
// only while at least one row is ticked (same shape as the discipline workbench's CaseBulkBar: a status count, the actions, Clear) and builds ONE
// link per format: the print pack restricted to the ticked detachments (`?det=`), carrying the table's document selection (`?types=`) and, for
// the PDFs, the Paper select. "PDF — one list" is the compiled layout (`?layout=list`: one table of every guard, "Guard Name - Detachment"; its
// title is derived by the route from the ticked stores), "PDF — page per store" the cover index + a page-run per store; the wording matches the
// SA group download menus (DetachmentDownloadMenu, HardCopiesSection). `?minGuards=` is deliberately NOT passed: a ticked site is wanted whatever its size, and the Sites select scopes only
// the all-detachments pack. All three go through ChasePackButton (progress + "was that really a file" check), since a selection of
// dozens of sites is the same whole-table read as the full pack.
// `pack` picks which pack the ticks feed: the default 'print' (the chase print pack, `packHref`) or 'hard-copies' (the Overview Hard copies
// card's own pack, `hardCopiesHref`: a sheet per ticked site of the originals still owed). Everything else about the bar is shared.
// Another page's pack (Accessibility's chase pack) passes `hrefFor` (+ `filenameBase`, `storeWord`) instead of `pack`; the bar itself is not forked.

import { MAX_PACK_DETACHMENTS, hardCopiesHref, packHref, type DownloadKind, type PackLayout } from '@/lib/doc201/chase-downloads'
import type { Doc201DocSelection } from '@/lib/doc201/doc-selection'
import type { PaperSize } from '@/lib/doc201/pdf/paper'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import ChasePackButton from './ChasePackButton'

export type SelectionPack = 'print' | 'hard-copies'

const BAR_BUTTON = 'inline-flex items-center gap-1.5 rounded-md border border-blue-300 bg-white px-2.5 py-1.5 text-xs font-medium text-blue-800 hover:bg-blue-100'

export default function DetachmentSelectionBar({
  detachmentIds, selection, paper, onClear, noun = 'detachment', offPageCount = 0, pack = 'print',
  hrefFor: customHrefFor, filenameBase: customFilenameBase, storeWord = 'store',
}: {
  /** The ticked detachments, in table order. */
  detachmentIds: readonly string[]
  selection?: Doc201DocSelection
  paper?: PaperSize
  onClear: () => void
  noun?: string
  /** How many of the ticked rows are not on the page being shown (paging keeps ticks). */
  offPageCount?: number
  /** Which pack the links build. Default 'print' = today's chase print pack. */
  pack?: SelectionPack
  /** Builds the three links for another page's pack (instead of `pack`). */
  hrefFor?: (kind: DownloadKind, opts: { detachmentIds: readonly string[]; layout?: PackLayout }) => string
  /** Download filename stem used while a link's own header is not read (default per `pack`). */
  filenameBase?: string
  /** What the "PDF — page per …" button calls one page-run (default 'store'). */
  storeWord?: string
}) {
  const count = detachmentIds.length
  if (count === 0) return null
  const tooMany = count > MAX_PACK_DETACHMENTS
  const tooManyTitle = `Tick at most ${MAX_PACK_DETACHMENTS} ${noun}s per download (${count} ticked).`
  const hardCopies = pack === 'hard-copies'
  const hrefFor = customHrefFor
    ?? ((kind: DownloadKind, o: { detachmentIds: readonly string[]; layout?: PackLayout }) =>
      (hardCopies ? hardCopiesHref : packHref)(kind, { selection, paper, ...o }))
  const listTitle = `One PDF: one table of every guard in the ${count} ticked ${noun}${count === 1 ? '' : 's'}, 'Guard Name - Detachment'`
  const pdfTitle = hardCopies
    ? `One PDF: a Hard copies sheet for each of the ${count} ticked ${noun}${count === 1 ? '' : 's'}`
    : `One PDF: a cover index + a chase list for each of the ${count} ticked ${noun}${count === 1 ? '' : 's'}`
  const xlsxTitle = hardCopies
    ? `One workbook: a Summary sheet + one Hard copies sheet per ticked ${noun}`
    : `One workbook: an "All guards" sheet + one sheet per ticked ${noun}`
  const filenameBase = customFilenameBase ?? (hardCopies ? '201-hard-copies-selection' : '201-chase-pack-selection')
  return (
    <div
      role="region"
      aria-label={`Selected ${noun}s`}
      className="flex flex-wrap items-center gap-2 rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-sm text-blue-900"
    >
      <span role="status" aria-live="polite" className="font-medium">{count} selected{offPageCount > 0 ? ` (${offPageCount} on other pages)` : ''}</span>
      <span aria-hidden="true" className="h-4 w-px bg-blue-200" />
      <ChasePackButton
        kind="pdf"
        href={hrefFor('pdf', { detachmentIds, layout: 'list' })}
        label="PDF — one list"
        title={tooMany ? tooManyTitle : listTitle}
        fallbackFilename={`${filenameBase}-list.pdf`}
        disabled={tooMany}
        className={BAR_BUTTON}
        busyHint="Building the selected list. Keep this tab open."
      />
      <ChasePackButton
        kind="pdf"
        href={hrefFor('pdf', { detachmentIds })}
        label={`PDF — page per ${storeWord}`}
        title={tooMany ? tooManyTitle : pdfTitle}
        fallbackFilename={`${filenameBase}.pdf`}
        disabled={tooMany}
        className={BAR_BUTTON}
        busyHint="Building the selected sheets. Keep this tab open."
      />
      <ChasePackButton
        kind="xlsx"
        href={hrefFor('xlsx', { detachmentIds })}
        label="Excel"
        title={tooMany ? tooManyTitle : xlsxTitle}
        fallbackFilename={`${filenameBase}.xlsx`}
        disabled={tooMany}
        className={BAR_BUTTON}
        busyHint="Building the selected sheets. Keep this tab open."
      />
      <button
        type="button"
        onClick={onClear}
        className={cn(TAP_MD, 'inline-flex items-center rounded-md px-2.5 py-1.5 text-xs font-medium text-blue-800 underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}
      >
        Clear
      </button>
    </div>
  )
}
