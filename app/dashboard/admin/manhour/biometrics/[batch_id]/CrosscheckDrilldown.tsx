'use client'

import { photoHref } from '@/lib/storage/media-href'
import { useEffect, useRef } from 'react'
import { TYPE_LABELS, describeViolation } from '@/lib/manhour/violation-labels'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

type DarSide = {
  status_code: string
  time_in: string | null
  time_out: string | null
  unmanned_reason: string | null
  notes: string | null
  photo_urls: string[]
} | null

type BioSide = {
  event_type: string
  in_at: string | null
  out_at: string | null
  cluster_size_in: number
  cluster_size_out: number
} | null

export function CrosscheckDrilldown({
  guardName,
  workDate,
  shift,
  violationType,
  violationData,
  dar,
  bio,
  onClose,
}: {
  guardName: string
  workDate: string
  shift: 'DS' | 'NS'
  violationType: string
  violationData: Record<string, unknown>
  dar: DarSide
  bio: BioSide
  onClose: () => void
}) {
  // Always mounted while open — the parent unmounts on close, so pass `true`.
  const dialogRef = useRef<HTMLDivElement>(null)
  useFocusTrap(true, dialogRef)

  // Escape to close + body scroll lock — matches PhotoLightbox pattern.
  // Focus restore is handled by the parent (ReconcileQueue) via useDrawerFocus shape 2.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose()
    }
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    document.addEventListener('keydown', onKey)
    return () => {
      document.body.style.overflow = prev
      document.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  return (
    // tap-ok: full-screen backdrop — the dialog card below stops propagation,
    // so this div's onClick is the "click outside to close" affordance, not a
    // control a thumb needs to hit precisely; it is already the whole screen.
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={`${TYPE_LABELS[violationType] ?? violationType} — ${guardName} ${workDate} ${shift}`}
      className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-xl max-w-3xl w-full p-5 shadow-xl max-h-[90dvh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between mb-4">
          <div>
            <div className="font-semibold text-base">{guardName} · {workDate} · {shift}</div>
            <div className="text-sm font-medium text-rose-700 mt-0.5">
              {TYPE_LABELS[violationType] ?? violationType}
            </div>
            {Object.keys(violationData).length > 0 && (
              <div className="text-xs text-stone-500 mt-1">{describeViolation(violationType, violationData)}</div>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className={cn('ml-4 shrink-0 w-8 h-8 rounded-full bg-stone-100 hover:bg-stone-200 text-stone-600 hover:text-stone-900 flex items-center justify-center text-lg leading-none', TAP_ICON_MD)}
          >
            ×
          </button>
        </div>

        {/* Side-by-side columns */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {/* DAR side */}
          <section className="rounded-lg border border-stone-200 p-3">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-stone-400 mb-3">
              DAR (supervisor sign-off)
            </h3>
            {dar ? (
              <dl className="text-sm space-y-1.5">
                <Row label="Status code" value={dar.status_code} />
                <Row label="Time in" value={dar.time_in ? formatPhtDateTime(new Date(dar.time_in), 'numeric') : '—'} />
                <Row label="Time out" value={dar.time_out ? formatPhtDateTime(new Date(dar.time_out), 'numeric') : '—'} />
                {dar.unmanned_reason && <Row label="Unmanned reason" value={dar.unmanned_reason} />}
                {dar.notes && (
                  <div className="pt-1 text-stone-600 text-xs italic">{dar.notes}</div>
                )}
                {dar.photo_urls.length > 0 && (
                  <div className="flex gap-2 flex-wrap pt-2">
                    {dar.photo_urls.map((p) => photoHref(p)).filter((u): u is string => u !== null).map((u) => (
                      <a key={u} href={u} target="_blank" rel="noreferrer" className={cn('block rounded overflow-hidden border border-stone-200 hover:opacity-80', TAP_MD)}>
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={u}
                          alt="DAR photo"
                          className="object-cover w-[72px] h-[72px]"
                        />
                      </a>
                    ))}
                  </div>
                )}
              </dl>
            ) : (
              <p className="text-sm text-stone-400">No DAR row for this guard/date/shift.</p>
            )}
          </section>

          {/* Biometric side */}
          <section className="rounded-lg border border-stone-200 p-3">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-stone-400 mb-3">
              Biometric (deduped event)
            </h3>
            {bio ? (
              <dl className="text-sm space-y-1.5">
                <Row label="Event type" value={bio.event_type} />
                <Row label="In at" value={bio.in_at ? formatPhtDateTime(new Date(bio.in_at), 'numeric') : '—'} />
                <Row label="Out at" value={bio.out_at ? formatPhtDateTime(new Date(bio.out_at), 'numeric') : '—'} />
                <Row label="Cluster in" value={String(bio.cluster_size_in)} />
                <Row label="Cluster out" value={String(bio.cluster_size_out)} />
              </dl>
            ) : (
              <p className="text-sm text-stone-400">No scan event for this guard/date/shift.</p>
            )}
          </section>
        </div>
      </div>
    </div>
  )
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="inline text-stone-500">{label}: </dt>
      <dd className="inline font-medium">{value}</dd>
    </div>
  )
}
