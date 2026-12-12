'use client'
import { useEffect, useMemo, useRef, useState } from 'react'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { CHECK_CASES, compareCases } from '@/lib/datetime/check-cases'
import { loadSentry } from '@/lib/monitoring/sentry-lazy'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

const RECEIPT_TIMEOUT_MS = 8000
const LOAD_TIMEOUT_MS = 15000
const NOTICES = {
  failed: "Couldn't reach Sentry — check the connection and tap again.",
  unconfigured: "Sentry isn't configured on this site.",
  unconfirmed: "Couldn't confirm delivery — it may still arrive later. Tap to send again.",
} as const

type Row = { id: string; label: string; server: string }
type Env = { ua: string; zone: string; canary: string }

export function DatetimeCheckClient({ rows }: { rows: Row[] }) {
  const [browser, setBrowser] = useState<Record<string, string> | null>(null)
  const [env, setEnv] = useState<Env | null>(null)
  // idle → sending → sent | idle (+ a notice: failed / unconfigured / unconfirmed — all allow a retry)
  const [sent, setSent] = useState<'idle' | 'sending' | 'sent'>('idle')
  const [notice, setNotice] = useState('')
  const [eventId, setEventId] = useState('')
  const attempts = useRef(0)

  useEffect(() => {
    const out: Record<string, string> = {}
    for (const c of CHECK_CASES) out[c.id] = formatPhtDateTime(c.iso, c.preset, c.opts)
    setBrowser(out)
    // datetime-join-ok: diagnostic canary — the legacy one-call form, computed only after mount, never rendered by the server
    const canary = new Date('2026-10-04T12:05:09Z').toLocaleString('en-PH', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Manila' })
    setEnv({ ua: navigator.userAgent, zone: Intl.DateTimeFormat().resolvedOptions().timeZone, canary })
  }, [])

  const result = useMemo(() => (browser ? compareCases(rows, browser) : null), [rows, browser])
  const bad = result?.filter((r) => !r.ok) ?? []

  // Not captureExceptionLazy: it swallows an SDK-load failure by design, which would let this
  // button claim "Sent" on a blocked or offline network. And not flush(): @sentry/core 10.52.0
  // resolves it true even when every send was rejected or queued by the offline transport
  // (utils/promisebuffer.js:66-67 allSettled → true; transports/offline.js:124-128 store.push, return {}).
  // The only receipt for one event is the client's own 'afterSendEvent' hook: client.js:491 emits
  // it for every sendEvent with the transport's response, and {} (no statusCode) when the send
  // threw or was queued (client.js:591-605). "Sent" therefore means a 2xx for THIS event id.
  const send = async () => {
    if (!result || !env || sent === 'sending' || sent === 'sent') return
    setSent('sending')
    setNotice('')
    let off: (() => void) | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let loadTimer: ReturnType<typeof setTimeout> | undefined
    let outcome: 'sent' | 'unconfirmed' | 'failed' | 'unconfigured' = 'failed'
    let shortId = ''
    try {
      const err = new Error('Datetime check result')
      err.name = 'DatetimeCheck'
      // A hung chunk fetch must not leave the button on "Sending…" forever → the "couldn't reach" state.
      const Sentry = await Promise.race([
        loadSentry(),
        new Promise<never>((_, reject) => { loadTimer = setTimeout(() => reject(new Error('Sentry load timed out')), LOAD_TIMEOUT_MS) }),
      ])
      clearTimeout(loadTimer)
      const client = Sentry.getClient?.()
      if (!client || !client.getDsn?.()) {
        outcome = 'unconfigured'
      } else {
        let id = ''
        const receipt = new Promise<number | undefined>((resolve) => {
          off = client.on('afterSendEvent', (event, response) => {
            if (id && event.event_id === id) resolve(response?.statusCode)
          })
          timer = setTimeout(() => resolve(undefined), RECEIPT_TIMEOUT_MS)
        })
        // Per-attempt fingerprint: the SDK's default Dedupe integration drops an event equal to the
        // PREVIOUS captured one (type, value, frames AND fingerprint — dedupe.js:98-104, :150-173), set on
        // capture not delivery, so without this every retry after a 429/timeout would be silently dropped.
        attempts.current += 1
        id = Sentry.captureException(err, {
          level: bad.length ? 'warning' : 'info',
          fingerprint: ['datetime-check', String(attempts.current)],
          tags: {
            datetime_check: bad.length ? 'fail' : 'pass',
            datetime_mismatches: String(bad.length),
            datetime_canary_at: String(env.canary.includes(' at ')),
            datetime_zone: env.zone.slice(0, 64),
          },
          extra: { ua: env.ua, failing: bad.slice(0, 20) },
        })
        const status = id ? await receipt : undefined
        if (status !== undefined && status >= 200 && status < 300) {
          outcome = 'sent'
          shortId = id.slice(0, 8)
        } else {
          outcome = 'unconfirmed'
        }
      }
    } catch {
      outcome = 'failed'
    } finally {
      if (loadTimer !== undefined) clearTimeout(loadTimer)
      if (timer !== undefined) clearTimeout(timer)
      off?.()
    }
    if (outcome === 'sent') {
      setEventId(shortId)
      setSent('sent')
      return
    }
    setSent('idle')
    setNotice(NOTICES[outcome])
  }

  return (
    <section className="space-y-3">
      <p data-testid="dt-summary" role="status" aria-live="polite" className={`font-medium ${bad.length ? 'text-red-700' : 'text-green-700'}`}>
        {!result ? 'Checking…' : bad.length ? `${bad.length} of ${result.length} differ` : `All ${result.length} match`}
      </p>
      {env && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 text-xs">
          <dt>Browser</dt><dd data-testid="dt-ua" className="break-all">{env.ua}</dd>
          <dt>Device zone</dt><dd>{env.zone}</dd>
          <dt>Legacy one-call form</dt><dd>{env.canary} {env.canary.includes(' at ') ? '(this browser inserts " at ")' : ''}</dd>
        </dl>
      )}
      <button type="button" disabled={!result || sent === 'sending' || sent === 'sent'} onClick={() => void send()} className={`inline-flex items-center rounded bg-blue-600 px-3 py-2 text-sm text-white disabled:opacity-50 ${TAP_ALWAYS}`}>
        {sent === 'sending' ? 'Sending…' : sent === 'sent' ? `Sent to Sentry — event ${eventId}` : 'Send result to Sentry'}
      </button>
      <p role="status" aria-live="polite" className="text-sm text-red-700">
        {notice}
      </p>
      <table className="w-full text-xs">
        <thead><tr><th scope="col" className="text-left">Case</th><th scope="col" className="text-left">Server</th><th scope="col" className="text-left">This device</th><th scope="col"><span className="sr-only">Match</span></th></tr></thead>
        <tbody>
          {rows.map((r) => {
            const res = result?.find((x) => x.id === r.id)
            return (
              <tr key={r.id} className={res && !res.ok ? 'bg-red-50' : undefined}>
                <td>{r.label}</td>
                <td>{r.server}</td>
                <td>{res ? res.browser ?? '(missing)' : '…'}</td>
                <td>{res ? <><span aria-hidden>{res.ok ? '✓' : '✗'}</span><span className="sr-only">{res.ok ? 'Match' : 'Differs'}</span></> : ''}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </section>
  )
}
