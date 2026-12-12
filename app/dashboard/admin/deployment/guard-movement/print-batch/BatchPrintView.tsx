'use client'

// The one-window batch print controller (spec §5.7): ONE .print-root, ONE stylesheet, ONE window.print() and N
// passive MovementPrintDocuments with a page break between them. (Mounting N single-AO PrintViews would schedule N
// print calls, and the global print CSS pins every .print-root at the page origin, so they would overlap.)

import { useEffect, useRef } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import AppWindowPrintTip from '@/components/print/AppWindowPrintTip'
import { MovementPrintDocument, type PrintDocProps } from '../[id]/print/MovementPrintDocument'
import type { SignatureImages } from '@/lib/signatures/slots'
import { PRINT_CSS } from '../[id]/print/print-css'

export type BatchDoc = { id: string; props: PrintDocProps }
export type BatchSkipped = { id: string; reason: string; label?: string }
type Props =
  | { overCap: true; message: string; docs?: undefined; signatureImages?: undefined; skipped?: undefined; skippedTotal?: undefined }
  // `skipped` is already sliced server-side to PRINT_BATCH_SKIPPED_SHOWN; `skippedTotal` is the full count.
  // `signatureImages`: the signature data URLs the server resolved ONCE for the whole batch (shared by every document).
  | { overCap?: false; message?: undefined; docs: BatchDoc[]; signatureImages: SignatureImages; skipped: BatchSkipped[]; skippedTotal: number }

/** Longest the print waits for the logos and signatures to load before printing anyway. */
export const IMAGE_WAIT_CAP_MS = 10_000

export default function BatchPrintView(props: Props) {
  const docCount = props.overCap ? 0 : props.docs.length
  const rootRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (docCount === 0) return
    // Print once every image in the root has loaded (or errored), not after a fixed delay: a batch carries a logo and up
    // to two signatures per order, and printing before they arrive prints blank signature boxes. Capped, so one image
    // that never settles cannot block the dialog forever. `loading="lazy"` images below the fold would otherwise wait
    // for a scroll that never comes in a print window, so they are made eager first.
    const imgs = Array.from(rootRef.current?.querySelectorAll('img') ?? [])
    let printed = false
    const cleanups: (() => void)[] = []
    const printOnce = () => {
      if (printed) return
      printed = true
      window.print()
    }
    let pending = 0
    const settled = () => {
      pending -= 1
      if (pending === 0) printOnce()
    }
    for (const img of imgs) {
      img.loading = 'eager'
      if (img.complete) continue
      pending += 1
      let done = false
      const once = () => {
        if (done) return
        done = true
        settled()
      }
      img.addEventListener('load', once)
      img.addEventListener('error', once)
      cleanups.push(() => {
        img.removeEventListener('load', once)
        img.removeEventListener('error', once)
      })
    }
    const cap = setTimeout(printOnce, IMAGE_WAIT_CAP_MS)
    if (pending === 0) printOnce()
    return () => {
      printed = true // a late load/cap after unmount must not open the dialog
      clearTimeout(cap)
      cleanups.forEach((c) => c())
    }
  }, [docCount])

  if (props.overCap) {
    return (
      <div className="p-6 max-w-xl">
        <h1 className="text-base font-semibold">Narrow the filter</h1>
        <p className="mt-2 text-sm text-gray-600">{props.message}</p>
      </div>
    )
  }

  const { docs, signatureImages, skipped, skippedTotal } = props
  return (
    <div className="print-root" ref={rootRef}>
      <style>{PRINT_CSS}</style>

      <div className="toolbar">
        <div className="text-sm font-medium">
          {docs.length === 0 ? 'Nothing to print' : `${docs.length} ${docs.length === 1 ? 'order' : 'orders'}`}
        </div>
        {skippedTotal > 0 && (
          <div className="mt-2 text-xs text-gray-600" data-testid="skipped-list">
            <div className="font-medium">
              {skippedTotal} {skippedTotal === 1 ? 'row was' : 'rows were'} not printed
            </div>
            <ul className="mt-1 list-disc pl-5">
              {skipped.map((s) => (
                <li key={s.id}>{s.label ? `${s.label} — ` : ''}{s.reason}</li>
              ))}
            </ul>
            {skippedTotal > skipped.length && <div className="mt-1">…and {skippedTotal - skipped.length} more.</div>}
          </div>
        )}
        {docs.length > 0 && (
          <>
            {/* Real on-screen control (hidden in print by `.toolbar`), not paper output. */}
            <button onClick={() => window.print()} className={cn(TAP_MD, 'mt-2 text-sm border border-gray-300 rounded px-3 py-1 bg-white')}>
              Print
            </button>
            <AppWindowPrintTip className="ml-2" />
          </>
        )}
      </div>

      {docs.map((d, i) => (
        <section key={d.id} style={i > 0 ? { breakBefore: 'page', pageBreakBefore: 'always' } : undefined}>
          <MovementPrintDocument {...d.props} signatureImages={signatureImages} />
        </section>
      ))}
    </div>
  )
}
