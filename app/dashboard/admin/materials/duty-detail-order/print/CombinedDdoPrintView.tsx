'use client'

import { useRef } from 'react'
import { useSearchParams } from 'next/navigation'
import DdoPage from '@/components/ddo/DdoPage'
import { DDO_CSS, DDO_BULK_BASE_CSS } from '@/lib/ddo/print-css'
import type { DdoPrintGroup } from '@/lib/ddo/print-groups'
import type { SignatureImages } from '@/lib/signatures/slots'
import { useAutoPrint } from '@/lib/print/useAutoPrint'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import AppWindowPrintTip from '@/components/print/AppWindowPrintTip'
export type { DdoPrintGroup }

export default function CombinedDdoPrintView({
  groups, signatureImages,
}: { groups: DdoPrintGroup[]; signatureImages: SignatureImages }) {
  const viewOnly = useSearchParams().get('view') === '1'
  const rootRef = useRef<HTMLDivElement>(null)
  const printNow = useAutoPrint(rootRef, !viewOnly)

  let globalIdx = 0
  return (
    <div ref={rootRef} className="print-root">
      <style>{DDO_BULK_BASE_CSS + DDO_CSS}</style>
      <div className="toolbar">
        {/* This toolbar is display:none under @media print (print-css.ts) — the
            button only ever renders on-screen (the ?view=1 preview / a manual
            retry), so it's a real phone-reachable control, not print output. */}
        <button onClick={printNow} className={cn(TAP_MD, 'text-sm border border-gray-300 rounded px-3 py-1 bg-white')}>
          Print
        </button>
        <AppWindowPrintTip className="ml-2" />
      </div>
      {groups.map((g, gi) => {
        // Roster serial numbers restart per DDO; page X of Y is per DDO.
        let acc = 0
        const startNumbers = g.pages.map((p) => { const s = acc + 1; acc += p.rows.length; return s })
        return g.pages.map((p, i) => {
          const first = globalIdx === 0
          globalIdx += 1
          return (
            <DdoPage
              key={`${gi}-${i}`}
              data={p}
              signatureImages={signatureImages}
              first={first}
              voidLabel={g.voidLabel}
              startNumber={startNumbers[i]}
              pageNumber={i + 1}
              pageCount={g.pages.length}
            />
          )
        })
      })}
    </div>
  )
}
