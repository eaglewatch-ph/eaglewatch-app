'use client'

import { useCallback, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@/components/ui/dropdown-menu'
import { useUirCopy } from '@/lib/uir/use-uir-copy'
import { uirPdfHref } from '@/lib/uir/copy-uir'
import type { UirForCopy } from '@/lib/uir/format-uir-copy'
import { UirShareLinkDialog } from './UirShareLinkDialog'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { useReportText } from '@/components/reports/ai-grammar/ReportTextProvider'

// Detail page already loaded the whole UIR server-side, so no fetch — the
// plain `uir` object (RSC-serializable) is handed straight to the hook.
export default function UirDetailCopyButtons({
  uir,
  canEdit = false,
  aiReviewHint = false,
}: {
  uir: UirForCopy
  /** Classification axis, computed server-side and threaded down — never re-derive in a child. Defaults false so an unthreaded caller fails closed. */
  canEdit?: boolean
  /** The server-computed UIR review hint ANDed with canEdit by the page: the share dialog's pending-suggestions line (U9). Never the gate. */
  aiReviewHint?: boolean
}) {
  const text = useReportText() // the detail page's shared narrative: the copy must carry what is on screen
  const sharedValues = text?.values
  const merged = useMemo<UirForCopy>(() => (sharedValues ? ({ ...uir, ...sharedValues } as UirForCopy) : uir), [uir, sharedValues])
  const getUir = useCallback(async () => merged, [merged])
  const { copyText, copyEmail, copyLink, busy } = useUirCopy({ id: uir.id, getUir })
  const [shareOpen, setShareOpen] = useState(false)
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="sm" disabled={busy} className={TAP_ALWAYS}>
            Copy ▾
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onClick={copyText} disabled={busy}>📋 Copy</DropdownMenuItem>
          <DropdownMenuItem onClick={copyEmail} disabled={busy}>✉️ Copy for email</DropdownMenuItem>
          <DropdownMenuItem onClick={copyLink}>🔗 Copy link</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => window.open(uirPdfHref(uir.id), '_blank', 'noopener')}>
            📄 Download PDF
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={(e) => { e.preventDefault(); setShareOpen(true) }}>
            🌐 Share with client…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <UirShareLinkDialog uirId={uir.id} open={shareOpen} onOpenChange={setShareOpen} canEdit={canEdit} aiReviewHint={aiReviewHint} reviewStatus={uir.review_status} />
    </>
  )
}
