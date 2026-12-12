'use client'

// Side-by-side DAR vs sound-off for one DMC cell where the two disagree
// (spec §2b). Overlay and Escape-to-close follow AddGuardToDmcModal; focus uses useFocusTrap;
// the modal landmarks (role="dialog", aria-modal, labelled title) are added on
// top. The action does not revalidate: the parent decides what to refresh from
// onClose(refresh).
import { useEffect, useId, useRef, useState, useTransition } from 'react'
import { toast } from 'sonner'
import { resolveDarConflict } from '@/lib/dmc/resolve-conflict'
import {
  isSessionComplete,
  spanHours,
  type ConflictField,
  type DarConflictView,
  type ResolutionLite,
} from '@/lib/dmc/dar-source'
import { formatPhtTimeIso } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { PhtDate } from '@/components/datetime/PhtDate'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { actionFailureText } from '@/lib/ui/failure-text'
import { OWN_DAR_CONFLICT_NOTICE } from '@/lib/dtr/own-record-text'

export type DarConflictTarget = {
  view: DarConflictView
  guardName: string
  detachmentName: string
  canResolve: boolean
  /** The viewer's own time record (isOwnDtrCell): no resolve controls, the own-record reason instead of the role sentence. */
  ownRecord?: boolean
  darHref: string | null
}

const GENERIC_ERROR = 'Could not resolve this cell. Try again.'
const HOURS_TOLERANCE_MIN = 30

const STATUS_LABEL: Record<string, string> = {
  present: 'Present', day_off: 'Day off', leave: 'Leave', absent: 'Absent',
}
function statusLabel(s: string): string {
  if (STATUS_LABEL[s]) return STATUS_LABEL[s]
  const t = s.replace(/_/g, ' ')
  return t.charAt(0).toUpperCase() + t.slice(1)
}
const fmtTime = (iso: string | null) => (iso ? formatPhtTimeIso(iso) : '—')
const fmtHours = (h: number | null) => (h === null ? '—' : `${h.toFixed(1)} h`)

function historyLine(r: ResolutionLite): string {
  const what = r.choice === 'keep_dar' ? 'Kept the DAR' : 'Used the sound-off'
  return `${what} · ${r.resolvedByName ?? 'Unknown'} · ${formatPhtDateTime(r.resolvedAt, 'medium')}`
}

const btnBase = `${TAP_MD} text-sm px-3 py-1.5 rounded-lg border disabled:opacity-50`
const btnNeutral = `${btnBase} border-gray-300 bg-white hover:bg-gray-100 text-gray-700`
const btnPrimary = `${btnBase} border-slate-900 bg-slate-900 hover:bg-slate-800 text-white`

export default function DarConflictPanel({
  target,
  onClose,
}: {
  target: DarConflictTarget
  onClose: (refresh: boolean) => void
}) {
  const { view, guardName, detachmentName, canResolve, ownRecord = false, darHref } = target
  const titleId = useId()
  const [note, setNote] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  // Escape takes the pure-close path, like the sibling modals. It is ignored
  // while a resolve is in flight: closing then would skip the refresh the
  // resolve needs. There is deliberately no backdrop-click close.
  const pendingRef = useRef(pending)
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    pendingRef.current = pending
    onCloseRef.current = onClose
  })
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape' && !pendingRef.current) onCloseRef.current(false)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  // Keep Tab / Shift+Tab inside the dialog, move focus in on open and give it back
  // to whatever opened it on close (shared with CoguardsModal and the other
  // hand-rolled aria-modal dialogs).
  const dialogRef = useRef<HTMLDivElement>(null)
  useFocusTrap(true, dialogRef)

  const so = view.soundoff
  const fields = new Set<ConflictField>(view.fields)
  const noDarEntry = view.darEntryId === null && view.blocked === null
  const hoursOnly = view.fields.length > 0 && view.fields.every((f) => f === 'hours')
  const complete = isSessionComplete(so)
  const span = spanHours(so)
  const soHoursHint = !so.isDayOff && span !== null && (so.hours === null || Math.abs(span - so.hours) >= 0.05)
    ? `start→end ${span.toFixed(1)} h` : null
  // Decision 23: copying the times leaves a big declared-vs-span gap visible.
  const hoursGap = !so.isDayOff && so.hours !== null && span !== null
    && Math.abs(so.hours - span) * 60 >= HOURS_TOLERANCE_MIN - 1e-9
  const history = [...view.history].sort((a, b) => Date.parse(b.resolvedAt) - Date.parse(a.resolvedAt))

  const rows: Array<{ field: ConflictField; label: string; dar: string; so: string; hint?: string | null }> = [
    { field: 'status', label: 'Status', dar: statusLabel(view.dar.status), so: so.isDayOff ? 'Day off' : 'Present' },
    { field: 'time_in', label: 'In', dar: fmtTime(view.dar.timeIn), so: so.isDayOff ? '—' : fmtTime(so.startAt) },
    { field: 'time_out', label: 'Out', dar: fmtTime(view.dar.timeOut), so: so.isDayOff ? '—' : fmtTime(so.endAt) },
    { field: 'hours', label: 'Hours', dar: fmtHours(view.dar.hours), so: so.isDayOff ? '—' : fmtHours(so.hours), hint: soHoursHint },
  ]

  function resolve(choice: 'keep_dar' | 'use_soundoff') {
    setError(null)
    startTransition(async () => {
      let res: Awaited<ReturnType<typeof resolveDarConflict>>
      try {
        res = await resolveDarConflict({
          guardId: view.guardId,
          workDate: view.workDate,
          detachmentId: view.detachmentId,
          darEntryId: view.darEntryId ?? '',
          choice,
          token: view.token,
          note: note.trim() || null,
        })
      } catch (e) {
        setError(actionFailureText(e, GENERIC_ERROR))
        return
      }
      if ('ok' in res) {
        toast.success(choice === 'keep_dar' ? 'Kept the DAR.' : 'DAR amended from the sound-off.')
        onClose(true)
      } else if (res.stale) {
        toast.error(res.error)
        onClose(true)
      } else {
        setError(res.error)
      }
    })
  }

  const darLink = (label: string) => darHref && (
    <a href={darHref} className={`inline-flex items-center ${btnNeutral}`}>{label}</a>
  )

  return (
    <div
      // tap-ok: full-screen backdrop — an inert overlay (closes via Close / Escape only), not a discrete tap target
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-4 overflow-y-auto"
    >
      <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal='true' aria-labelledby={titleId} className="bg-white outline-none rounded-xl shadow-xl w-full max-w-lg mt-16">
        <div className="px-5 py-4 border-b border-gray-100">
          <h2 id={titleId} className="text-base font-semibold text-gray-900">{guardName}</h2>
          <p className="text-xs text-gray-500 mt-0.5">
            {detachmentName} · <PhtDate ymd={view.workDate} />
          </p>
        </div>

        <div className="px-5 py-4 space-y-4">
          <table className="w-full text-sm border-separate border-spacing-0">
            <caption className="sr-only">DAR compared with the sound-off</caption>
            <thead>
              <tr className="text-xs font-medium text-gray-500 text-left">
                <td className="w-[4.5rem] pb-1"><span className="sr-only">Field</span></td>
                <th scope="col" className="pb-1 px-2 font-medium">DAR</th>
                <th scope="col" className="pb-1 px-2 font-medium">Sound-off</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const diff = fields.has(r.field)
                const cell = `px-2 py-1.5 align-top ${diff ? 'bg-amber-50 text-amber-900 font-medium' : 'text-gray-700'}`
                return (
                  <tr key={r.field} data-field={r.field} data-diff={diff ? 'true' : undefined}>
                    <th scope="row" className={`${cell} text-left rounded-l font-normal ${diff ? '' : 'text-gray-500'}`}>{r.label}</th>
                    <td className={cell}>{r.dar}</td>
                    <td className={`${cell} rounded-r`}>
                      {r.so}
                      {r.hint && <span className="block text-xs font-normal text-gray-500">{r.hint}</span>}
                      {diff && <span className="sr-only"> (differs)</span>}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>

          {view.blocked === 'multiple_dar_entries' ? (
            <div className="space-y-2">
              <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                This guard is on more than one DAR entry for this date. Fix it in the DAR first.
              </p>
              {darLink('Open in DAR')}
            </div>
          ) : ownRecord ? (
            // The DAR stays reachable: its own-line guard refuses only a closed period, and darHref is set only when the viewer can amend it.
            <div className="space-y-2">
              <p className="text-sm text-muted-foreground">{OWN_DAR_CONFLICT_NOTICE}</p>
              {darLink('Open in DAR')}
            </div>
          ) : !canResolve ? (
            <p className="text-sm text-gray-600">Only the site&apos;s supervisor or an admin can resolve this day.</p>
          ) : (
            <div className="space-y-3">
              {hoursOnly && (
                <p className="text-sm text-gray-700">
                  Only the reported hours differ — fix them in the DAR, or keep the DAR.
                </p>
              )}
              <label className="block text-xs font-medium text-gray-600">
                Note (optional)
                <textarea
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  maxLength={500}
                  rows={2}
                  disabled={pending}
                  className={`${TAP_MD} mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-normal text-gray-900`}
                />
              </label>
              {noDarEntry && (
                <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                  This cell cannot be resolved here — open the DAR.
                </p>
              )}
              {noDarEntry && !hoursOnly && darLink('Open in DAR')}
              {!hoursOnly && !complete && (
                <p className="text-xs text-gray-600">The sound-off is incomplete — use the DAR to fix it.</p>
              )}
              {!hoursOnly && complete && hoursGap && so.hours !== null && span !== null && (
                <p className="text-xs text-amber-800">
                  The guard reported {so.hours.toFixed(1)} h but sounded off {span.toFixed(1)} h apart.
                  {' '}Using the sound-off copies the times, so the hours will still differ — you may need to fix them in the DAR.
                </p>
              )}
              {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
              <div className="flex gap-2 flex-wrap">
                <button type="button" onClick={() => resolve('keep_dar')} disabled={pending || noDarEntry} className={btnPrimary}>
                  Keep DAR
                </button>
                {hoursOnly ? darLink('Edit in DAR') : (
                  <button
                    type="button"
                    onClick={() => resolve('use_soundoff')}
                    disabled={pending || noDarEntry || !complete}
                    className={btnNeutral}
                  >
                    Use sound-off
                  </button>
                )}
              </div>
            </div>
          )}

          {history.length > 0 && (
            <div>
              <h3 className="text-xs font-medium text-gray-500 mb-1">Past resolutions</h3>
              <ul className="space-y-1 text-xs text-gray-600">
                {history.map((r, i) => (
                  <li key={`${r.resolvedAt}-${i}`}>
                    <span>{historyLine(r)}</span>
                    {r.note && <span className="block text-gray-500">“{r.note}”</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        <div className="px-5 py-3 border-t border-gray-100 flex justify-end">
          <button type="button" onClick={() => onClose(false)} disabled={pending} className={btnNeutral}>
            Close
          </button>
        </div>
      </div>
    </div>
  )
}
