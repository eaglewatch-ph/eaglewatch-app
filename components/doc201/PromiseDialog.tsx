'use client'

// "Record promise" (HR, on someone's behalf: R6-5, R9-3) and "Mark original collected" (supervisor: R7-2, R8-8) in ONE dialog. On open it
// asks the server for the lanes (a pending renewal is the DEFAULT: "For the renewal submitted 6 Nov — pending" vs "For the current
// document — expires 1 Mar 2026", switchable), the server's PHT day (date default today + 7, bounds today..today + 30) and, for HR, the
// promiser picker (the record's guard or a supervisor assigned / covering today). The server re-validates everything. T9 places it.

import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import {
  getCollectDialogData, getPromiseDialogData, markOriginalCollected, recordHardCopyPromise, type PromiseDialogData,
} from '@/lib/doc201/promise-actions'
import { defaultPromiseDate, promiseBounds, promiseDateMessage, promiseDateProblem } from '@/lib/doc201/promise-dates'
import { defaultLane } from '@/lib/doc201/promise-lanes'
import { actionFailureText, failedText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'

export type PromiseDialogTarget = { employeeId: string; docKey: string; docLabel: string; guardName: string }
export type PromiseDialogMode = 'hr_promise' | 'collected'

export default function PromiseDialog({ target, mode, onClose, onBehalf = false }: {
  target: PromiseDialogTarget | null
  mode: PromiseDialogMode
  onClose: () => void
  /** HR recording 'collected' for a supervisor: the server sends the supervisor picker and the action takes the picked supervisor. */
  onBehalf?: boolean
}) {
  const safeRefresh = useSafeRefresh()
  // A failed save leaves the dialog open with the typed date / note, so the recovery refresh is owed to the CLOSE (fresh props must not wipe
  // the open form). `skipIf` is read live when the probe settles; the owed flag clears only when a refresh actually ran.
  const openRef = useRef(!!target)
  const owedRef = useRef(false)
  useEffect(() => {
    openRef.current = !!target
    if (target || !owedRef.current) return
    void safeRefresh({ skipIf: () => openRef.current, onRefreshed: () => { owedRef.current = false } })
  }, [target, safeRefresh])
  // The host may unmount this dialog while a refresh is still owed (a literal `open`, a parent that stops rendering it). This cleanup runs after
  // useSafeRefresh's own (declared earlier), so the call lands on the unmounted instance and is handed to the settler instead of being lost.
  useEffect(() => () => { if (owedRef.current) void safeRefresh() }, [safeRefresh])
  const [data, setData] = useState<PromiseDialogData | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [laneIdx, setLaneIdx] = useState(0)
  const [promiserIdx, setPromiserIdx] = useState(0)
  const [date, setDate] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Minted once per open so a retry after a lost response is idempotent (the writer returns ok / already).
  const promiseId = useRef<string>('')

  useEffect(() => {
    if (!target) return
    let live = true
    setData(null); setLoadError(null); setError(null); setLaneIdx(0); setPromiserIdx(0); setDate(''); setBusy(false)
    promiseId.current = crypto.randomUUID()
    const load = mode === 'collected' ? getCollectDialogData : getPromiseDialogData
    const call = mode === 'collected' && onBehalf
      ? getCollectDialogData(target.employeeId, target.docKey, true)
      : load(target.employeeId, target.docKey)
    call
      .then((res) => {
        if (!live) return
        if ('error' in res) { setLoadError(res.error); return }
        setData(res.data); setDate(defaultPromiseDate(res.data.today))
      })
      .catch((e) => { if (live) setLoadError(actionFailureText(e, "Couldn't load the form — reload and try again.")) })
    return () => { live = false }
  }, [target, mode, onBehalf])

  function close() { if (!busy) onClose() }
  const lane = data ? (data.lanes[laneIdx] ?? defaultLane(data.lanes)) : null
  const problem = data ? promiseDateProblem(date, data.today) : null
  const bounds = data ? promiseBounds(data.today) : null
  // HR opens 'collected' on a supervisor's behalf: the server then sends the supervisor picker (a supervisor's own session sends none).
  const hrCollected = mode === 'collected' && onBehalf && !!data
  const onBehalfUser = hrCollected ? (data!.promisers[promiserIdx]?.userId ?? null) : null
  const verb = mode === 'collected' ? 'Record' : 'Record'
  const done = mode === 'collected' ? 'recorded' : 'recorded'

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!target || !data || !lane || problem || busy) return
    if (mode === 'collected' && hrCollected && !onBehalfUser) { setError('Pick the supervisor who collected it.'); return }
    setBusy(true); setError(null)
    try {
      const res = mode === 'collected'
        ? await markOriginalCollected({ employeeId: target.employeeId, docKey: target.docKey, handOverBy: date, lane: lane.target, promiseId: promiseId.current, ...(hrCollected ? { onBehalfOfUserId: onBehalfUser ?? '' } : {}) })
        : await recordHardCopyPromise({
            employeeId: target.employeeId, docKey: target.docKey, promisedBy: date, lane: lane.target, promiseId: promiseId.current,
            promiser: (() => {
              const p = data.promisers[promiserIdx]
              return p?.role === 'supervisor' && p.userId ? { role: 'supervisor' as const, userId: p.userId } : { role: 'guard' as const }
            })(),
          })
      // The server answered (ok or a returned error): drop a stale connection-lost toast. An ok revalidated the pages, so only a returned error can owe a refresh.
      const refreshOwed = noteServerReached()
      if ('error' in res) {
        setError(res.error); setBusy(false)
        // The action revalidated nothing on these paths: repaint exactly once.
        if (('stale' in res && res.stale) || ('uncertain' in res && res.uncertain)) { void safeRefresh(); owedRef.current = false }   // busy is already clear, so nothing is awaited
        else if (refreshOwed) owedRef.current = true   // owed to the close
        return
      }
      owedRef.current = false   // the action revalidated, which covers a refresh an earlier rejected save owed
      // The action revalidated the pages (h21): no refresh here.
      toast.success(mode === 'collected' ? 'Marked as collected.' : 'Due date saved.')
      setBusy(false); onClose()
    } catch (e) {
      addBreadcrumbLazy('action.rejected', mode === 'collected' ? 'doc201:mark-collected' : 'doc201:record-promise')
      setError(actionFailureText(e, maybeDoneText(verb, done))); setBusy(false)
      if (!isSignedOutRejection(e)) owedRef.current = true   // the write may have landed: repaint when the dialog closes (a signed-out rejection wrote nothing, and the repaint would redirect to /login)
    }
  }

  return (
    <Dialog open={!!target} onOpenChange={(o) => { if (!o) close() }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{mode === 'collected' ? 'Mark original collected' : 'Set due date'}</DialogTitle>
          <DialogDescription>{target ? `${target.docLabel} — ${target.guardName}` : ''}</DialogDescription>
        </DialogHeader>
        {!data && !loadError && <p className="text-sm text-gray-500" role="status">Loading…</p>}
        {loadError && <p className="text-sm text-red-600" role="alert">{loadError}</p>}
        {data && (
          <form onSubmit={onSubmit} className="space-y-4">
            {data.lanes.length === 0 ? (
              <p className="text-sm text-red-600" role="alert">{failedText('Loading this document')} The guard has no document of this type on file and no renewal pending.</p>
            ) : (
              <fieldset className="space-y-1">
                <legend className="text-sm font-medium leading-none">For which document?</legend>
                {data.lanes.map((l, i) => (
                  <label key={l.lane} className="flex min-h-[44px] items-center gap-2 text-sm sm:min-h-0 cursor-pointer">
                    <input type="radio" name="promise-lane" className="h-4 w-4 shrink-0" checked={laneIdx === i} onChange={() => setLaneIdx(i)} disabled={busy} />
                    <span>{l.label}</span>
                  </label>
                ))}
              </fieldset>
            )}
            {(mode === 'hr_promise' || hrCollected) && (
              <div className="space-y-1.5">
                <Label htmlFor="promise-by">{mode === 'collected' ? 'Collected by' : 'Due date set by'}</Label>
                <select
                  id="promise-by" value={promiserIdx} onChange={(e) => setPromiserIdx(Number(e.target.value))} disabled={busy}
                  className="min-h-[44px] w-full rounded-md border border-gray-300 bg-white px-2 text-base sm:min-h-0 sm:text-sm"
                >
                  {data.promisers.map((p, i) => <option key={`${p.role}:${p.userId ?? 'guard'}`} value={i}>{p.label}</option>)}
                </select>
              </div>
            )}
            <div className="space-y-1.5">
              <Label htmlFor="promise-date">{mode === 'collected' ? (hrCollected ? 'Will hand the original to HR by' : "I'll hand the original to HR by") : 'Will hand in the original by'}</Label>
              <Input
                id="promise-date" type="date" required min={bounds?.min} max={bounds?.max} value={date} disabled={busy}
                onChange={(e) => setDate(e.target.value)} className="text-base sm:text-sm min-h-[44px] sm:min-h-0"
              />
              {problem && <p className="text-xs text-red-600" role="alert">{promiseDateMessage(problem)}</p>}
            </div>
            {error && <p className="text-sm text-red-600" role="alert">{error}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={close}>Cancel</Button>
              <Button type="submit" disabled={busy || !lane || !!problem}>{busy ? 'Saving…' : mode === 'collected' ? 'Mark collected' : 'Set due date'}</Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}
