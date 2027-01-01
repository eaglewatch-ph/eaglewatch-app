'use client'

// Screen + print face for the office guest Wi-Fi QR poster. Uses the shared
// .print-root/.no-print isolation pattern (app/globals.css)
// so printing yields just the poster card, ready to tape by the HR desk.

import { useRef, useState } from 'react'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'
import Image from 'next/image'
import { Printer, Download, Copy, Check } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { printPoster } from './print-poster'

function CopyButton({ value, what }: { value: string; what: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'refused'>('idle')
  const flashTimer = useResetTimer()
  return (
    <div className="no-print flex max-w-[12rem] flex-col items-end gap-1">
      <Button
        type="button"
        variant="outline"
        size="sm"
        className={TAP_MD}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value)
            setState('copied')
            flashTimer.after(() => setState('idle'), 1500)
          } catch {
            // No clipboard (http, or permission refused): say so, or the last thing copied gets pasted instead.
            flashTimer.cancel()
            setState('refused')
          }
        }}
      >
        {state === 'copied' ? <Check className="text-success-fg" aria-hidden="true" /> : <Copy aria-hidden="true" />}
        {state === 'copied' ? 'Copied' : 'Copy'}{' '}
        <span className="sr-only">{what}</span>
      </Button>
      {state === 'refused' && (
        <p role="alert" className="text-right text-xs text-danger-fg">Couldn&apos;t copy the {what}. Select it and copy it by hand.</p>
      )}
    </div>
  )
}

export default function WifiQrPanel({
  ssid,
  password,
  svg,
  pngDataUrl,
}: {
  ssid: string
  password: string
  svg: string
  pngDataUrl: string
}) {
  const cardRef = useRef<HTMLDivElement>(null)
  return (
    <div className="mx-auto max-w-3xl p-6">
      <div className="no-print mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-foreground">Office guest Wi-Fi</h2>
          <p className="mt-1 text-sm text-muted-foreground">Print the poster, or let guards and visitors scan it from your screen.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button asChild variant="outline" className={TAP_MD}>
            {/* tap-ok: Button asChild — Radix Slot merges the parent's inline-flex + TAP_MD onto this link */}
            <a href={pngDataUrl} download={`${ssid}-wifi-qr.png`}>
              <Download aria-hidden="true" /> Download PNG
            </a>
          </Button>
          <Button type="button" onClick={() => printPoster(cardRef.current)} className={TAP_MD}>
            <Printer aria-hidden="true" /> Print poster
          </Button>
        </div>
      </div>

      <div ref={cardRef} data-poster="wifi" className="print-root mx-auto max-w-lg rounded-2xl border-2 border-foreground bg-card p-8 text-center shadow-sm">
        <Image src="/logo.png" alt="Eagle Watch" width={72} height={72} className="mx-auto object-contain" />
        <h3 className="mt-3 text-2xl font-extrabold tracking-tight text-foreground">EWI Office Wi-Fi</h3>
        <p className="mt-1 text-sm font-medium text-muted-foreground">Free Wi-Fi for guards &amp; visitors</p>

        <div
          role="img"
          aria-label="QR code to join the guest Wi-Fi"
          className="mx-auto mt-6 w-64 max-w-full [&_svg]:h-auto [&_svg]:w-full"
          dangerouslySetInnerHTML={{ __html: svg }}
        />
        <p className="mt-4 text-base font-semibold text-foreground">
          Scan with your phone camera to connect
        </p>

        <div className="mx-auto mt-6 max-w-xs space-y-2 rounded-lg bg-muted p-4 text-left text-sm print:bg-card">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-xs uppercase tracking-wide text-muted-foreground">Network</div>
              <div className="break-all font-mono font-semibold text-foreground">{ssid}</div>
            </div>
            <CopyButton value={ssid} what="network name" />
          </div>
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-xs uppercase tracking-wide text-muted-foreground">Password</div>
              <div className="break-all font-mono font-semibold text-foreground">{password}</div>
            </div>
            <CopyButton value={password} what="password" />
          </div>
        </div>

        <p className="mt-5 text-xs text-muted-foreground">Eagle Watch Integrated Security Agency, Inc.</p>
      </div>
    </div>
  )
}
