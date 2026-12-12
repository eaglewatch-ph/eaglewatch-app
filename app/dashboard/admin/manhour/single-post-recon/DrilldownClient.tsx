// app/dashboard/admin/manhour/single-post-recon/DrilldownClient.tsx
'use client'
import { useMemo, useState } from 'react'
import { FLAG_LABELS, SEVERITY } from '@/lib/manhour/single-post-recon'
import type { Discrepancy } from '@/lib/manhour/single-post-recon'
import { groupEscalatable, ESCALATABLE_FLAGS, type EscalatableGroup } from '@/lib/manhour/single-post-recon-escalate'
import type { FiledCase } from '@/lib/manhour/single-post-recon-escalations-query'
import { EscalateModal } from './EscalateModal'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'

const TONE: Record<string, string> = {
  high: 'bg-rose-100 text-rose-800 ring-rose-200',
  medium: 'bg-amber-100 text-amber-800 ring-amber-200',
  low: 'bg-gray-100 text-gray-700 ring-gray-200',
}

function EvidenceRow({ x }: { x: { photoPath: string | null; latitude: number | null; longitude: number | null } }) {
  const [lightbox, setLightbox] = useState(false)
  const hasGps = x.latitude != null && x.longitude != null
  const hasPhoto = !!x.photoPath
  if (!hasGps && !hasPhoto) return null
  const mapsUrl = hasGps ? `https://www.google.com/maps?q=${x.latitude},${x.longitude}` : null
  return (
    <div className="mt-1.5 flex items-center gap-3">
      {hasGps && (
        <a href={mapsUrl!} target="_blank" rel="noreferrer" className={cn('text-xs text-blue-600 hover:underline inline-flex items-center', TAP_MD)}>
          📍 {x.latitude!.toFixed(4)}, {x.longitude!.toFixed(4)}
        </a>
      )}
      {hasPhoto && (
        <>
          <button type="button" onClick={() => setLightbox(true)} className={cn('shrink-0', TAP_ICON_MD)} aria-label="View sound-off photo">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={x.photoPath!} alt="Sound-off photo" className="h-10 w-10 rounded object-cover border border-gray-200 hover:opacity-80 transition-opacity" />
          </button>
          {lightbox && (
            // tap-ok: full-screen lightbox backdrop (`fixed inset-0 … bg-black/70`) whose only handler is click-outside-to-close — already far larger than 44px in both axes, the constant would do nothing
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" onClick={() => setLightbox(false)}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={x.photoPath!} alt="Sound-off photo (full size)" className="max-h-[90dvh] max-w-[90vw] rounded-lg shadow-xl" onClick={(e) => e.stopPropagation()} />
            </div>
          )}
        </>
      )}
    </div>
  )
}

export function DrilldownClient({
  discrepancies, filed, periodAnchor, canEdit = false,
}: {
  discrepancies: Discrepancy[]
  filed: FiledCase[]
  periodAnchor: string
  /** Manhour-section edit right (classification axis), computed once in
   *  page.tsx via canEditSection. Defaults to false so a missing prop fails
   *  closed — the Escalate buttons and their selection checkboxes drop out and
   *  the drilldown stays a pure read surface (flags, evidence, "Filed:" links). */
  canEdit?: boolean
}) {
  // Filed lookup keyed by `${guard_id}|${flag_code}`.
  const filedByKey = useMemo(() => {
    const m = new Map<string, FiledCase>()
    for (const f of filed) m.set(`${f.guard_id}|${f.flag_code}`, f)
    return m
  }, [filed])

  const escalatable = useMemo(() => groupEscalatable(discrepancies), [discrepancies])
  const others = useMemo(() => discrepancies.filter((d) => !ESCALATABLE_FLAGS.has(d.flag)), [discrepancies])

  const [modalGroups, setModalGroups] = useState<EscalatableGroup[] | null>(null)
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set())

  const unfiled = escalatable.filter((g) => !filedByKey.has(`${g.guard_id}|${g.flag_code}`))

  function toggleSelect(key: string) {
    setSelectedKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key); else next.add(key)
      return next
    })
  }

  if (discrepancies.length === 0 && filed.length === 0) {
    return <div className="rounded-lg border border-dashed border-gray-300 p-8 text-center text-sm text-gray-500">No flags for this detachment this period.</div>
  }

  return (
    <div className="space-y-6">
      {/* Filed this period — survives even if the live flag later clears */}
      {filed.length > 0 && (
        <section>
          <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-gray-500">Filed this period</h2>
          <ul className="space-y-1.5">
            {filed.map((f) => (
              <li key={f.id} className="flex items-center justify-between rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs">
                <span className="text-gray-700">
                  <span className="font-medium">{FLAG_LABELS[f.flag_code as keyof typeof FLAG_LABELS] ?? f.flag_code}</span>
                  {' · '}{f.work_dates.length} date{f.work_dates.length === 1 ? '' : 's'}
                </span>
                {f.ias_id ? (
                  <a href={`/dashboard/admin/human-resources/employees/${f.guard_id}?tab=discipline-information`} className={cn('font-medium text-emerald-700 hover:underline inline-flex items-center', TAP_MD)}>
                    {f.blotter_case_no ?? 'View'} →
                  </a>
                ) : (
                  <span className="text-gray-400">Filed (pending link)</span>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Escalatable guard-fault groups */}
      {escalatable.length > 0 && (
        <section>
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-gray-500">Escalatable flags</h2>
            {!canEdit && (
              <span className="text-[11px] text-gray-500 italic">
                Read-only access for your classification
              </span>
            )}
            {canEdit && selectedKeys.size > 0 && (
              <button
                type="button"
                onClick={() => setModalGroups(unfiled.filter((g) => selectedKeys.has(`${g.guard_id}|${g.flag_code}`)))}
                className={cn('rounded-lg bg-rose-600 px-3 py-1 text-xs font-medium text-white hover:bg-rose-700', TAP_MD)}
              >
                Escalate selected ({selectedKeys.size})
              </button>
            )}
          </div>
          <ul className="space-y-2">
            {escalatable.map((g) => {
              const key = `${g.guard_id}|${g.flag_code}`
              const f = filedByKey.get(key)
              return (
                <li key={key} className="rounded-lg border border-gray-200 bg-white p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      {/* Selection only feeds the bulk Escalate button, so it
                          goes away with it for a read-only classification. */}
                      {!f && canEdit && (
                        <label className={cn('mr-2 inline-flex items-center align-middle', TAP_MD)}>
                          {/* tap-ok: native checkbox — the wrapping label above is the 44px-tall hit area and forwards the tap */}
                          <input
                            type="checkbox"
                            checked={selectedKeys.has(key)}
                            onChange={() => toggleSelect(key)}
                            aria-label={`Select ${g.guard_name ?? g.guard_id} ${FLAG_LABELS[g.flag_code]}`}
                          />
                        </label>
                      )}
                      <span className={`mr-2 inline-flex items-center rounded-full px-2 py-0.5 text-[11px] ring-1 ${TONE[SEVERITY[g.flag_code]]}`}>{FLAG_LABELS[g.flag_code]}</span>
                      <span className="text-sm font-medium text-gray-900">{g.guard_name ?? g.guard_id}</span>
                      <span className="ml-2 text-xs text-gray-500">{g.dates.length} date{g.dates.length === 1 ? '' : 's'}</span>
                    </div>
                    {f ? (
                      <a href={`/dashboard/admin/human-resources/employees/${g.guard_id}?tab=discipline-information`} className={cn('text-xs font-medium text-emerald-700 hover:underline inline-flex items-center', TAP_MD)}>
                        Filed: {f.blotter_case_no ?? 'IAS'} →
                      </a>
                    ) : (
                      canEdit && <button type="button" onClick={() => setModalGroups([g])} className={cn('rounded-lg bg-rose-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-rose-700', TAP_MD)}>
                        Escalate to IAS
                      </button>
                    )}
                  </div>
                  <ul className="mt-2 space-y-1">
                    {g.dates.map((d) => (
                      <li key={d.work_date} className="text-xs text-gray-600">
                        <span className="font-mono text-gray-500">{d.work_date}{d.shift ? ` · ${d.shift}` : ''}</span>
                        {d.detail ? <span className="ml-2">{d.detail}</span> : null}
                        <EvidenceRow x={d} />
                      </li>
                    ))}
                  </ul>
                </li>
              )
            })}
          </ul>
        </section>
      )}

      {/* Non-escalatable flags (office-fault + data-cleanup) — review only */}
      {others.length > 0 && (
        <section>
          <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-gray-500">Review only</h2>
          <ul className="space-y-2">
            {others.map((x, i) => (
              <li key={`${x.guard_id}-${x.work_date}-${x.flag}-${i}`} className="rounded-lg border border-gray-200 bg-white p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <span className={`mr-2 inline-flex items-center rounded-full px-2 py-0.5 text-[11px] ring-1 ${TONE[SEVERITY[x.flag]]}`}>{FLAG_LABELS[x.flag]}</span>
                    <span className="text-sm font-medium text-gray-900">{x.guard_name ?? x.guard_id}</span>
                    <span className="ml-2 text-xs text-gray-500">{x.work_date}{x.shift ? ` · ${x.shift}` : ''}</span>
                  </div>
                  {x.soundoffId ? (
                    <a href={`/dashboard/reports/guard/soundoff/${x.soundoffId}/edit`} className={cn('text-xs text-indigo-600 hover:underline inline-flex items-center', TAP_MD)}>Fix sound-off →</a>
                  ) : (
                    <span className="text-xs text-gray-400">no sound-off on file</span>
                  )}
                </div>
                {x.detail && <p className="mt-1 text-xs text-gray-600">{x.detail}</p>}
                <EvidenceRow x={x} />
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* canEdit is re-asserted here as the backstop: both triggers above are
          already hidden, so the modal can only be reached by a path that
          shouldn't exist — and its File button writes. */}
      {canEdit && modalGroups && modalGroups.length > 0 && (
        <EscalateModal groups={modalGroups} periodAnchor={periodAnchor} onClose={() => { setModalGroups(null); setSelectedKeys(new Set()) }} />
      )}
    </div>
  )
}
