'use client'

import { useRef } from 'react'
import { useSearchParams } from 'next/navigation'
import DdoPage from '@/components/ddo/DdoPage'
import { DDO_CSS, DDO_BULK_BASE_CSS } from '@/lib/ddo/print-css'
import type { DdoPageData } from '@/lib/ddo/types'
import type { SignatureImages } from '@/lib/signatures/slots'
import { useAutoPrint } from '@/lib/print/useAutoPrint'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import AppWindowPrintTip from '@/components/print/AppWindowPrintTip'

export default function BulkDdoPrintView({
  pages, signatureImages, voidLabel,
}: { pages: DdoPageData[]; signatureImages: SignatureImages; voidLabel: string | null }) {
  // `?view=1` renders without popping the print dialog (matches the AO route).
  const viewOnly = useSearchParams().get('view') === '1'
  const rootRef = useRef<HTMLDivElement>(null)
  const printNow = useAutoPrint(rootRef, !viewOnly)

  // Serial number of each page's first row (continuous across pages).
  let acc = 0
  const startNumbers = pages.map((p) => { const start = acc + 1; acc += p.rows.length; return start })

  return (
    <div ref={rootRef} className="print-root">
      <style>{DDO_BULK_BASE_CSS + DDO_CSS}</style>
      <div className="toolbar">
        <button onClick={printNow} className={cn(TAP_MD, 'text-sm border border-gray-300 rounded px-3 py-1 bg-white')}>
          Print
        </button>
        <AppWindowPrintTip className="ml-2" />
      </div>
      {pages.map((p, i) => (
        <DdoPage
          key={i}
          data={p}
          signatureImages={signatureImages}
          first={i === 0}
          voidLabel={voidLabel}
          startNumber={startNumbers[i]}
          pageNumber={i + 1}
          pageCount={pages.length}
        />
      ))}
    </div>
  )
}
