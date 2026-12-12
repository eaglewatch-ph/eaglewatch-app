// app/dashboard/admin/notifications/settings/VolumeEditor.tsx
'use client'
import { useEffect, useRef, useState, useTransition } from 'react'
import type { NotificationSource } from '@/lib/notifications/registry-types'
import { updateNotificationRegistry } from './actions'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const THROTTLE_PRESETS: { label: string; value: number | null }[] = [
  { label: 'Off — every fire emails', value: null },
  { label: 'At most 1 per 15 min', value: 900 },
  { label: 'At most 1 per hour', value: 3600 },
  { label: 'At most 1 per 4 hours', value: 14400 },
  { label: 'At most 1 per 12 hours', value: 43200 },
  { label: 'At most 1 per day', value: 86400 },
]

type DigestCadence = 'daily' | 'weekly' | 'off'

const CADENCE_PRESETS: { label: string; value: DigestCadence | null }[] = [
  { label: "Cron schedule (default)", value: null },
  { label: 'At most daily', value: 'daily' },
  { label: 'At most weekly', value: 'weekly' },
  { label: 'Off — skip the email digest', value: 'off' },
]

export function humanThrottle(seconds: number): string {
  if (seconds % 86400 === 0) return `${seconds / 86400}d`
  if (seconds % 3600 === 0) return `${seconds / 3600}h`
  return `${Math.round(seconds / 60)}m`
}

export function VolumeEditor(props: {
  source: NotificationSource; notifKey: string
  throttleSeconds: number | null; fanoutCap: number | null
  emailChannelOn: boolean
  isDigest?: boolean
  digestCadence?: DigestCadence | null
  /** Which cadence overrides this kind honestly supports (from
   *  EMAIL_CONTROL_META.cadenceOptions — e.g. ['off'] for kinds that stamp
   *  events on discovery and can't aggregate held days). Absent = all three.
   *  The null "Cron schedule (default)" option is always offered. */
  cadenceOptions?: DigestCadence[]
}) {
  const [open, setOpen] = useState(false)
  const [throttle, setThrottle] = useState<number | null>(props.throttleSeconds)
  const [cap, setCap] = useState<string>(props.fanoutCap != null ? String(props.fanoutCap) : '')
  const [cadence, setCadence] = useState<DigestCadence | null>(props.digestCadence ?? null)
  const [pending, start] = useTransition()
  const [err, setErr] = useState<string | null>(null)
  const wrapperRef = useRef<HTMLDivElement>(null)

  function close() {
    setThrottle(props.throttleSeconds)
    setCap(props.fanoutCap != null ? String(props.fanoutCap) : '')
    setCadence(props.digestCadence ?? null)
    setErr(null); setOpen(false)
  }

  function save() {
    setErr(null)
    const capNum = cap.trim() === '' ? null : Number(cap)
    if (capNum !== null && (!Number.isInteger(capNum) || capNum <= 0)) {
      setErr('Cap must be a positive whole number'); return
    }
    start(async () => {
      const r = await updateNotificationRegistry(props.source, props.notifKey, {
        email_throttle_seconds: throttle, email_fanout_cap: capNum,
        ...(props.isDigest ? { email_digest_cadence: cadence } : {}),
      })
      if (r.error) setErr(r.error); else setOpen(false)
    })
  }

  useEffect(() => {
    if (!open) return
    function onKeyDown(e: KeyboardEvent) { if (e.key === 'Escape') close() }
    function onMouseDown(e: MouseEvent) {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) close()
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('mousedown', onMouseDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('mousedown', onMouseDown)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  return (
    <div className="relative" ref={wrapperRef}>
      <button onClick={() => setOpen(o => !o)}
        className={cn(TAP_MD, 'inline-flex items-center rounded-md border border-border bg-muted px-3 text-xs font-medium text-foreground hover:border-muted-foreground')}>
        Email volume
      </button>
      {open && (
        <div className="absolute left-0 z-50 mt-1 w-80 max-w-[calc(100vw-4rem)] rounded-lg border bg-card p-3 shadow-lg">
          <div className="text-xs font-semibold mb-2">Email volume controls</div>

          <label className="block text-xs font-medium mb-1">Per-person email throttle</label>
          <select
            value={throttle ?? ''}
            onChange={e => setThrottle(e.target.value === '' ? null : Number(e.target.value))}
            className={cn(TAP_SELECT_MD, 'w-full rounded border px-2 py-1 text-base md:text-sm bg-background mb-1')}
          >
            {THROTTLE_PRESETS.map(p => (
              <option key={p.label} value={p.value ?? ''}>{p.label}</option>
            ))}
            {/* A DB value outside the presets (e.g. set via SQL) must not
                silently render as "Off" and get nulled on the next Save. */}
            {throttle != null && !THROTTLE_PRESETS.some(p => p.value === throttle) && (
              <option value={throttle}>Custom — at most 1 per {humanThrottle(throttle)}</option>
            )}
          </select>
          <p className="text-xs text-muted-foreground mb-3">
            Minimum gap between emails of this kind to the same person. The in-app
            notification always arrives — only the email is held back.
          </p>

          <label className="block text-xs font-medium mb-1">Fan-out cap (recipients per fire)</label>
          <input
            type="number" min={1} value={cap} onChange={e => setCap(e.target.value)}
            placeholder="No cap"
            className={cn(TAP_MD, 'w-full rounded border px-2 py-1 text-base md:text-sm bg-background mb-1')}
          />
          <p className="text-xs text-muted-foreground mb-1">
            Safety guard against oversized audiences — if one fire would email more
            people than this, the whole email blast is skipped (in-app still delivered).
            Not a frequency control; use the throttle for that.
          </p>

          {!props.emailChannelOn && (throttle != null || cap.trim() !== '') && (
            <p className="text-xs text-warning-fg mb-1">
              Email channel is off for this kind — these controls are staged and take
              effect when email is re-enabled.
            </p>
          )}

          {props.isDigest && (() => {
            // Per-kind honest options: the null "Cron schedule" default is
            // always offered; daily/weekly/off only when the kind supports
            // them (kinds with no accumulation window offer 'off' only —
            // see cadenceOptions in email-controls-meta.ts).
            const presets = CADENCE_PRESETS.filter(p =>
              p.value === null || !props.cadenceOptions || props.cadenceOptions.includes(p.value))
            return (
            <>
              <label className="block text-xs font-medium mb-1 mt-2">Digest cadence</label>
              <select
                value={cadence ?? ''}
                onChange={e => setCadence(e.target.value === '' ? null : (e.target.value as DigestCadence))}
                className={cn(TAP_SELECT_MD, 'w-full rounded border px-2 py-1 text-base md:text-sm bg-background mb-1')}
              >
                {presets.map(p => (
                  <option key={p.label} value={p.value ?? ''}>{p.label}</option>
                ))}
                {/* A DB value outside this kind's allowed options (e.g. set
                    via SQL) must not silently render as the default and get
                    nulled on the next Save — mirror the throttle select. */}
                {cadence != null && !presets.some(p => p.value === cadence) && (
                  <option value={cadence}>Custom — {cadence}</option>
                )}
              </select>
              <p className="text-xs text-muted-foreground mb-1">
                Slows down or turns off this digest without touching who receives it.
                &quot;Off&quot; skips the email; the underlying data is unaffected.
              </p>
            </>
            )
          })()}

          {err && <div className="text-xs text-destructive mt-1">{err}</div>}
          <div className="flex justify-end gap-2 mt-3">
            <button onClick={close} className={cn(TAP_MD, 'text-xs px-2 py-1 rounded border')}>Cancel</button>
            <button onClick={save} disabled={pending}
              className={cn(TAP_MD, 'text-xs px-2 py-1 rounded bg-primary text-primary-foreground disabled:opacity-50')}>
              {pending ? 'Saving…' : 'Save'}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
