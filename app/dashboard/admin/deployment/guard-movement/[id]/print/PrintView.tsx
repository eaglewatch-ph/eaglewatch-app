'use client'

import { useRef } from 'react'
import { useSearchParams } from 'next/navigation'
import { useAutoPrint } from '@/lib/print/useAutoPrint'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import AppWindowPrintTip from '@/components/print/AppWindowPrintTip'
import { MovementPrintDocument, type PrintDocRenderProps } from './MovementPrintDocument'
import { PRINT_CSS } from './print-css'

/** The single-order print controller: ONE print root, ONE `window.print()`, wrapping ONE passive document. (The
 *  batch route has its own controller around N documents.) */
export default function PrintView(props: PrintDocRenderProps) {
  // `?view=1` opens the rendered order for reading WITHOUT popping the print
  // dialog (the "View AO" affordance); the bare /print URL still auto-prints
  // (the "Print AO" affordance). The on-page Print button works in both modes.
  const viewOnly = useSearchParams().get('view') === '1'
  const rootRef = useRef<HTMLDivElement>(null)
  const printNow = useAutoPrint(rootRef, !viewOnly)

  return (
    <div ref={rootRef} className="print-root">
      <style>{PRINT_CSS}</style>

      <div className="toolbar">
        {/* Real on-screen control (hidden via `.toolbar{display:none}` in @media print above), not paper output — sized like any other admin button. */}
        <button onClick={printNow} className={cn(TAP_MD, 'text-sm border border-gray-300 rounded px-3 py-1 bg-white')}>
          Print
        </button>
        <AppWindowPrintTip className="ml-2" />
      </div>

      <MovementPrintDocument {...props} />
    </div>
  )
}
