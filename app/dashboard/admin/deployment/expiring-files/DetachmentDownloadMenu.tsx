// app/dashboard/admin/deployment/expiring-files/DetachmentDownloadMenu.tsx
'use client'

// "Download" (icon-only in the desktop tables) beside a detachment row's View: a small menu with that detachment's chase list as PDF or Excel (the existing
// detachment/[id]/pdf and /xlsx routes), carrying the table's current document selection (?types=) and, for the PDF, the Paper select.
// An SA group's menu (`detachmentIds`) has three items instead: "PDF — one list" (first: the compiled table of every store's guards, titled with the
// group's label), "PDF — page per store" (the print pack, a page-run per store) and "Excel".
//
// Built on the app's Radix dropdown (components/ui/dropdown-menu, the same primitive CardMenu and the detachment row actions use), which
// brings aria-haspopup/aria-expanded on the trigger, arrow-key navigation, Escape to close and focus returned to the trigger. The items are
// plain links (asChild): the PDF opens in a new tab, the workbook downloads. Both stop propagation so a click inside the menu - which
// React bubbles out of the portal to the row - can never toggle the row's drill.

import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { detachmentChaseHref, packHref } from '@/lib/doc201/chase-downloads'
import type { Doc201DocSelection } from '@/lib/doc201/doc-selection'
import type { PaperSize } from '@/lib/doc201/pdf/paper'
import { ChevronDown, Download } from 'lucide-react'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'

export default function DetachmentDownloadMenu({
  detachmentId, detachmentIds, detachmentName, selection, paper, size = 'xs', hrefs,
}: {
  /** One detachment's own chase list (the detachment/<id> routes). */
  detachmentId?: string
  /** An SA group's stores: ONE print pack over all of them (the `?det=` of the ticked-rows download). Used instead of detachmentId. */
  detachmentIds?: readonly string[]
  /** The row's name; for a group, its label. */
  detachmentName: string
  /** The table's document selection; omit for "every document". */
  selection?: Doc201DocSelection
  paper?: PaperSize
  size?: 'xs' | 'sm'
  /** Another page's ready-made links (Accessibility's chase pack): used verbatim instead of the Expiring files routes. */
  hrefs?: { pdf: string; xlsx: string; pdfList?: string | null }
}) {
  // The table rows (xs) get an icon-only trigger so View + Download stay a tight pair; the phone cards (sm) keep the word.
  const compact = size === 'xs'
  const many = detachmentIds != null
  const pdf = hrefs ? hrefs.pdf : many ? packHref('pdf', { selection, paper, detachmentIds }) : detachmentChaseHref(detachmentId as string, 'pdf', { selection, paper })
  const pdfList = hrefs ? hrefs.pdfList ?? null : many ? packHref('pdf', { selection, paper, detachmentIds, layout: 'list' }) : null
  const xlsx = hrefs ? hrefs.xlsx : many ? packHref('xlsx', { selection, detachmentIds }) : detachmentChaseHref(detachmentId as string, 'xlsx', { selection })
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size={compact ? 'xs' : 'sm'}
          aria-label={`Download the chase list for ${detachmentName}`}
          title="Download PDF or Excel"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
          className={cn(compact ? TAP_ICON_MD : TAP_MD, compact && 'gap-0.5')}
        >
          {compact ? <Download aria-hidden="true" /> : 'Download'}
          <ChevronDown aria-hidden="true" className="size-3 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[10rem]" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
        {pdfList && (
          <DropdownMenuItem asChild>
            {/* tap-ok: asChild pair - the DropdownMenuItem primitive carries TAP_MD + flex, merged onto this anchor via Radix Slot */}
            <a href={pdfList} target="_blank" rel="noopener noreferrer" title="One compiled chase list (PDF) of every guard in this group, each with their store">PDF — one list</a>
          </DropdownMenuItem>
        )}
        <DropdownMenuItem asChild>
          {/* tap-ok: asChild pair - the DropdownMenuItem primitive carries TAP_MD + flex, merged onto this anchor via Radix Slot */}
          <a href={pdf} target="_blank" rel="noopener noreferrer" title={many ? 'Printable chase lists (PDF) for every store in this group, a page per store' : 'Printable chase list (PDF) for this detachment'}>{many ? 'PDF — page per store' : 'PDF'}</a>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          {/* tap-ok: asChild pair - the DropdownMenuItem primitive carries TAP_MD + flex, merged onto this anchor via Radix Slot */}
          <a href={xlsx} download title={many ? 'Excel chase lists for every store in this group' : 'Excel chase list for this detachment'}>Excel</a>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
