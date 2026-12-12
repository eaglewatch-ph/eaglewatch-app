'use client'

import { useRef } from 'react'
import { useSearchParams } from 'next/navigation'
import Image from 'next/image'
import { useAutoPrint } from '@/lib/print/useAutoPrint'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import AppWindowPrintTip from '@/components/print/AppWindowPrintTip'

type TimelineItem = {
  id: string
  text: string
  roleLabel: string | null
  occurredAt: string
}

export default function RecordPrintView({
  movementLabel, statusLabel, guard, detachment, effectiveDate, expectedReturn,
  reason, remarks, submittedBy, submittedAt, reference, timeline,
}: {
  movementLabel: string
  statusLabel: string
  guard: { full_name: string; guard_code: string; position: string }
  detachment: string
  effectiveDate: string
  expectedReturn: string
  reason: string
  remarks: string
  submittedBy: string
  submittedAt: string
  reference: string
  timeline: TimelineItem[]
}) {
  // `?view=1` opens the record for reading WITHOUT popping the print dialog
  // (matches the AO printable's "View" vs "Print" affordances). The on-page
  // Print button works in both modes.
  const viewOnly = useSearchParams().get('view') === '1'
  const rootRef = useRef<HTMLDivElement>(null)
  const printNow = useAutoPrint(rootRef, !viewOnly)

  return (
    <div ref={rootRef} className="print-root">
      <style>{`
        @page { size: A4 portrait; margin: 14mm; }
        html, body { background: white; }
        @media print {
          /* Isolation from the app chrome is the shared .print-root rule in
             app/globals.css; this is the record's own print geometry. */
          .print-root {
            max-width: 100% !important;
            margin: 0 !important; padding: 0 !important;
          }
          .print-root .toolbar { display: none !important; }
        }
        .print-root { font-family: Arial, Helvetica, sans-serif; color: black; }
        .print-root .hdr { display: flex; align-items: center; justify-content: space-between; border-bottom: 2px solid #111; padding-bottom: 8px; }
        .print-root .hdr-left { display: flex; align-items: center; gap: 8px; }
        .print-root .hdr-brand { font-size: 12px; font-weight: bold; }
        .print-root .hdr-brand-sub { font-size: 9px; color: #333; }
        .print-root .hdr-right { text-align: right; font-size: 9px; color: #444; }
        .print-root .title { text-align: center; font-size: 16px; font-weight: bold; letter-spacing: .06em; margin-top: 12px; }
        .print-root .subtitle { text-align: center; font-size: 11px; color: #333; margin-top: 2px; margin-bottom: 14px; }
        .print-root .meta { display: grid; grid-template-columns: auto 1fr auto 1fr; gap: 6px 14px; font-size: 11px; }
        .print-root .meta .lbl { font-weight: bold; color: #111; white-space: nowrap; }
        .print-root .meta .full { grid-column: span 3; }
        .print-root .section-hdr { font-size: 11px; font-weight: bold; letter-spacing: .04em; text-transform: uppercase; color: #111; border-bottom: 1px solid #111; padding-bottom: 3px; margin-top: 20px; margin-bottom: 10px; }
        .print-root .tl { list-style: none; margin: 0; padding: 0; }
        .print-root .tl li { display: flex; gap: 8px; font-size: 11px; margin-bottom: 10px; page-break-inside: avoid; }
        .print-root .tl .dot { margin-top: 4px; width: 6px; height: 6px; border-radius: 50%; background: #555; flex-shrink: 0; }
        .print-root .tl .body .line { color: #111; }
        .print-root .tl .body .role { margin-left: 6px; font-size: 9px; font-weight: bold; color: #555; border: 1px solid #bbb; border-radius: 9px; padding: 0 5px; }
        .print-root .tl .body .ts { font-size: 9.5px; color: #555; margin-top: 1px; }
        .print-root .tl-empty { font-size: 11px; color: #666; font-style: italic; }
        .print-root .footer { margin-top: 24px; border-top: 1px dashed #999; padding-top: 6px; font-size: 8.5px; color: #555; display: flex; justify-content: space-between; }
        @media screen { .print-root { max-width: 820px; margin: 0 auto; padding: 28px; background: white; border: 1px solid #ddd; border-radius: 6px; } .print-root .toolbar { margin: -8px 0 16px; } }
      `}</style>

      <div className="toolbar">
        {/* Real on-screen control (hidden via `.toolbar{display:none}` in @media print above), not paper output — sized like any other admin button. */}
        <button onClick={printNow} className={cn(TAP_MD, 'text-sm border border-gray-300 rounded px-3 py-1 bg-white')}>
          Print
        </button>
        <AppWindowPrintTip className="ml-2" />
      </div>

      <div className="hdr">
        <div className="hdr-left">
          <Image src="/logo.png" alt="Eaglewatch" width={40} height={40} className="rounded-full" />
          <div>
            <div className="hdr-brand">EAGLEWATCH</div>
            <div className="hdr-brand-sub">SECURITY SERVICES</div>
          </div>
        </div>
        <div className="hdr-right">
          Ref: {reference}
        </div>
      </div>

      <div className="title">GUARD MOVEMENT RECORD</div>
      <div className="subtitle">{movementLabel} · {statusLabel}</div>

      <div className="meta">
        <div className="lbl">Guard:</div>
        <div>{guard.full_name}</div>
        <div className="lbl">Guard Code:</div>
        <div>{guard.guard_code}</div>

        <div className="lbl">Position:</div>
        <div>{guard.position || '—'}</div>
        <div className="lbl">Detachment:</div>
        <div>{detachment}</div>

        <div className="lbl">Movement:</div>
        <div>{movementLabel}</div>
        <div className="lbl">Current Status:</div>
        <div>{statusLabel}</div>

        <div className="lbl">Effective:</div>
        <div>{effectiveDate || '—'}</div>
        <div className="lbl">Expected Return:</div>
        <div>{expectedReturn || '—'}</div>

        <div className="lbl">Filed By:</div>
        <div>{submittedBy}</div>
        <div className="lbl">Filed At:</div>
        <div>{submittedAt}</div>

        {reason && (<><div className="lbl">Reason:</div><div className="full">{reason}</div></>)}
        {remarks && (<><div className="lbl">Remarks:</div><div className="full">{remarks}</div></>)}
      </div>

      <div className="section-hdr">Status History</div>
      {timeline.length === 0 ? (
        <div className="tl-empty">No recorded status changes for this movement.</div>
      ) : (
        <ol className="tl">
          {timeline.map((t) => (
            <li key={t.id}>
              <span className="dot" aria-hidden />
              <div className="body">
                <div className="line">
                  {t.text}
                  {t.roleLabel && <span className="role">{t.roleLabel}</span>}
                </div>
                <div className="ts">{t.occurredAt}</div>
              </div>
            </li>
          ))}
        </ol>
      )}

      <div className="footer">
        <span>Eaglewatch Security Services — internal movement record</span>
        <span>Filed {submittedAt}</span>
      </div>
    </div>
  )
}
