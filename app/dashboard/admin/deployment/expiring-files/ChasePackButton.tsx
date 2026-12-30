// app/dashboard/admin/deployment/expiring-files/ChasePackButton.tsx
'use client'

// The bulk chase pack covers every detachment and takes ~50s on production —
// it is the heaviest render in the app. As a plain `<a target="_blank">` that
// meant a blank new tab for the better part of a minute with nothing to say
// whether the request was alive, so operators re-clicked and queued a second
// 50s render behind the first.
//
// This fetches the same route instead, so the wait happens in a control the
// page owns: the button disables, counts elapsed seconds, and hands the blob
// to a synthetic `<a download>` when it lands.
//
// Two things this deliberately does NOT do:
//  - It does not become a server action. The route carries `maxDuration = 300`
//    and streams; a server action would have to base64 the buffer through the
//    10MB `serverActions.bodySizeLimit`, which a several-hundred-page pack
//    exceeds.
//  - It does not `window.open()` the object URL. The awaited fetch consumes the
//    user gesture, so the popup blocker eats it — a download always lands.
//
// The Excel twin (print-pack/xlsx) goes through the same button (`kind="xlsx"`): a workbook of every guard is a whole-table read too,
// and the same "was that a file or an error page" check applies — by content type, since the route answers failures with plain text.
//
// Only the bulk pack uses this. The per-detachment sheets render in 3–9s and
// stay plain links, where a new tab is the better affordance.

import { useCallback, useEffect, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/** Elapsed seconds after which the operator gets told this is normal, not stuck. */
const SLOW_HINT_AFTER_S = 8

/** Pull the server's filename out of Content-Disposition so the download keeps
 *  the route's `?types=` suffix and date stamp; fall back if it's absent. */
export function filenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback
  const match = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(header)
  const name = match?.[1]?.trim()
  if (!name) return fallback
  // Never let a header value walk out of the downloads folder.
  const base = name.split('/').pop()!.split('\\').pop()!
  return base.length > 0 ? base : fallback
}

export default function ChasePackButton({
  href,
  label,
  title,
  fallbackFilename,
  describedBy,
  kind = 'pdf',
  disabled = false,
  className,
  busyHint,
  noun = 'pack',
  onBusyChange,
}: {
  href: string
  label: string
  title: string
  fallbackFilename: string
  /** Space-separated id(s) of the control(s) that shape this href (e.g. a
   *  paper-size or pack-scope <select>) — sighted users read that from
   *  proximity, so a screen reader needs the same relationship spelled out
   *  since neither the button's own label nor its flat tab-order position
   *  says "these selects govern this download". */
  describedBy?: string
  /** What the route answers: a PDF (default) or the Excel workbook. */
  kind?: 'pdf' | 'xlsx'
  /** Not clickable (e.g. nothing ticked, or more ticked than the route accepts); `title` should say why. */
  disabled?: boolean
  /** Replaces the default outlined look (the selection bar styles it for its own background). */
  className?: string
  /** Replaces the "about a minute" wait note (and the tooltip while busy), for a smaller pack. */
  busyHint?: string
  /** What the messages call the file: "The pack could not be generated". */
  noun?: string
  /** Called with true while a render is in flight and false when it ends or this button unmounts - a host that can close (a menu) uses it to
   *  keep a stray click from dropping a minute-long render. */
  onBusyChange?: (busy: boolean) => void
}) {
  const [busy, setBusy] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const onBusyChangeRef = useRef(onBusyChange)
  useEffect(() => { onBusyChangeRef.current = onBusyChange })
  useEffect(() => {
    if (!busy) return
    onBusyChangeRef.current?.(true)
    return () => onBusyChangeRef.current?.(false)
  }, [busy])

  // Drop an in-flight render if the operator leaves the tab mid-wait.
  useEffect(() => () => abortRef.current?.abort(), [])

  useEffect(() => {
    if (!busy) return
    const id = setInterval(() => setElapsed((s) => s + 1), 1000)
    return () => clearInterval(id)
  }, [busy])

  const run = useCallback(async () => {
    if (busy) return
    const ctl = new AbortController()
    abortRef.current = ctl
    setBusy(true)
    setElapsed(0)
    setError(null)
    try {
      const res = await fetch(href, { signal: ctl.signal, credentials: 'same-origin' })
      const type = res.headers.get('content-type') ?? ''
      // Content-type, not res.ok: the route answers a render failure with
      // pdfErrorResponse's friendly HTML *500*, and an expired session with a
      // redirect fetch follows silently to the login PAGE — a 200 that is not a
      // PDF. Only `application/pdf` means we actually have a pack.
      const wantedType = kind === 'xlsx' ? 'spreadsheetml' : 'application/pdf'
      if (!type.includes(wantedType)) {
        setError(
          res.ok
            ? 'Your session expired. Reload the page, sign in again, then retry.'
            : `The ${noun} could not be generated. Try again — if it keeps failing, contact the administrator.`,
        )
        return
      }
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = filenameFromDisposition(res.headers.get('content-disposition'), fallbackFilename)
      document.body.appendChild(a)
      a.click()
      a.remove()
      // Don't revoke immediately — let the browser finish consuming the blob.
      setTimeout(() => URL.revokeObjectURL(url), 60_000)
    } catch (err) {
      if ((err as Error | undefined)?.name === 'AbortError') return
      // signed-out-ok: a plain fetch of a route, no server action: an expired session is the redirect-to-login branch above, a throw here is a network drop
      setError(`The ${noun} could not be downloaded. Check your connection and try again.`)
    } finally {
      abortRef.current = null
      setBusy(false)
    }
  }, [busy, href, fallbackFilename, kind, noun])

  return (
    <>
      <button
        type="button"
        onClick={run}
        disabled={busy || disabled}
        aria-busy={busy}
        aria-describedby={describedBy}
        title={busy ? busyHint ?? `Generating the ${noun} — this takes about a minute` : title}
        className={cn(
          TAP_MD,
          className ?? 'inline-flex items-center gap-1.5 rounded-md border border-gray-300 px-2.5 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50',
          'disabled:cursor-not-allowed disabled:opacity-60',
          busy && 'disabled:cursor-progress disabled:opacity-70',
        )}
      >
        {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
        {busy ? `Generating… ${elapsed}s` : label}
      </button>

      {/* Announced, not just drawn — the wait is long enough that a screen
          reader user needs to know it started and when it finished. */}
      <span role="status" aria-live="polite" className="text-xs">
        {busy && elapsed >= SLOW_HINT_AFTER_S && (
          <span className="text-gray-500">
            {busyHint ?? 'Building every detachment — about a minute. Keep this tab open.'}
          </span>
        )}
        {error && <span className="text-red-700">{error}</span>}
      </span>
    </>
  )
}
