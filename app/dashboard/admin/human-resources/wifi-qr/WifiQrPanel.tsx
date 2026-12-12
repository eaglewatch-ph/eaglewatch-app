'use client'

// Screen + print face for the office guest Wi-Fi QR poster. Uses the shared
// .print-root/.no-print isolation pattern (app/globals.css)
// so printing yields just the poster card, ready to tape by the HR desk.

import { useState } from 'react'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'
import Image from 'next/image'
import { Printer, Download, Copy, Check, Wifi } from 'lucide-react'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

function CopyButton({ value, what }: { value: string; what: string }) {
  const [copied, setCopied] = useState(false)
  const flashTimer = useResetTimer()
  return (
    <button
      type="button"
      title={`Copy ${what}`}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value)
          setCopied(true)
          flashTimer.after(() => setCopied(false), 1500)
        } catch {
          /* clipboard unavailable (http / permissions) — button is a convenience only */
        }
      }}
      className={cn(TAP_MD, 'no-print inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium text-gray-600 hover:bg-gray-50')}
    >
      {copied ? <Check className="h-3.5 w-3.5 text-green-600" /> : <Copy className="h-3.5 w-3.5" />}
      {copied ? 'Copied' : 'Copy'}
    </button>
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
  return (
    <div className="mx-auto max-w-3xl p-6">
      <div className="no-print mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold text-gray-900">
            <Wifi className="h-6 w-6 text-purple-600" /> WIFI QR
          </h1>
          <p className="mt-1 text-sm text-gray-500">
            Office guest Wi-Fi for guards and visitors — print the poster or let them scan it from your screen.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <a
            href={pngDataUrl}
            download={`${ssid}-wifi-qr.png`}
            className={cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded-md border px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50')}
          >
            <Download className="h-4 w-4" /> Download PNG
          </a>
          <button
            type="button"
            onClick={() => window.print()}
            className={cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded-md bg-purple-600 px-3 py-2 text-sm font-medium text-white hover:bg-purple-700')}
          >
            <Printer className="h-4 w-4" /> Print poster
          </button>
        </div>
      </div>

      <div className="print-root mx-auto max-w-lg rounded-2xl border-2 border-gray-900 bg-white p-8 text-center shadow-sm">
        <Image src="/logo.png" alt="Eagle Watch" width={72} height={72} className="mx-auto object-contain" />
        <h2 className="mt-3 text-2xl font-extrabold tracking-tight text-gray-900">EWI Office Wi-Fi</h2>
        <p className="mt-1 text-sm font-medium text-gray-600">Free Wi-Fi for guards &amp; visitors</p>

        <div
          className="mx-auto mt-6 w-64 max-w-full [&_svg]:h-auto [&_svg]:w-full"
          dangerouslySetInnerHTML={{ __html: svg }}
        />
        <p className="mt-4 text-base font-semibold text-gray-800">
          Scan with your phone camera to connect
        </p>

        <div className="mx-auto mt-6 max-w-xs space-y-2 rounded-lg bg-gray-50 p-4 text-left text-sm print:bg-white">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="text-xs uppercase tracking-wide text-gray-500">Network</div>
              <div className="font-mono font-semibold text-gray-900">{ssid}</div>
            </div>
            <CopyButton value={ssid} what="network name" />
          </div>
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="text-xs uppercase tracking-wide text-gray-500">Password</div>
              <div className="font-mono font-semibold text-gray-900">{password}</div>
            </div>
            <CopyButton value={password} what="password" />
          </div>
        </div>

        <p className="mt-5 text-xs text-gray-400">Eagle Watch Integrated Security Agency, Inc.</p>
      </div>

      <style>{`
        @media print {
          @page { margin: 14mm; }
          /* Isolation from the app chrome is the shared .print-root rule in
             app/globals.css; the card keeps its own width, centred. */
          .print-root { right: 0; margin: 0 auto !important; box-shadow: none !important; }
        }
      `}</style>
    </div>
  )
}
