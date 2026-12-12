'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import { Trash2 } from 'lucide-react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import type { InspectionRoundWindow, InspectionShift } from '@/lib/post-inspections/types'
import { validateRoundWindows } from '@/lib/post-inspections/settings'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { useServerDrafts } from '@/lib/ui/use-server-drafts'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { replaceRoundWindows } from '../actions'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

type Row = { round_no: number; start_time: string; end_time: string }

const hhmm = (t: string) => t.slice(0, 5) // Postgres time 'HH:MM:SS' → input value

// House rule S: one spelling for "the save may have landed" — the rejection handler below and the server's
// uncertain result (replaceRoundWindows) use the same sentence.
const SAVE_UNCERTAIN = 'Save failed — check your connection and try again. It may already be saved.'

export default function RoundWindowsEditor({
  detachmentId, roundWindows, rev, canEdit,
}: {
  detachmentId: string
  roundWindows: InspectionRoundWindow[]
  // inspection_configs.round_windows_rev as loaded: the save sends it back, and a stale one is refused.
  rev: number
  canEdit: boolean
}) {
  // The safe refresh after a save is fire-and-forget, so until it lands the `rev` prop is the OLD one and the
  // same admin's next save (the other shift, or this one again) would send it and stale itself. One value
  // shared by both shifts: the rev the last successful save returned. A save sends the larger of it and the
  // prop, so a prop that moves past it (another admin) wins. The drafts stay keyed on the PROP (server truth).
  const [knownRev, setKnownRev] = useState(0)
  const sendRev = Math.max(rev, knownRev)
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Round time-windows</CardTitle>
        <p className="text-sm text-muted-foreground">
          Optional. Used to infer the round when a supervisor files, power the
          &quot;Round N closes in…&quot; countdown, and detect missed rounds. Night-shift
          windows may cross midnight. Filing outside a window is flagged, never blocked.
        </p>
      </CardHeader>
      <CardContent className="grid gap-6 md:grid-cols-2">
        {(['DS', 'NS'] as const).map((shift) => {
          const initial = roundWindows
            .filter((w) => w.shift === shift)
            .map((w) => ({ round_no: w.round_no, start_time: hhmm(w.start_time), end_time: hhmm(w.end_time) }))
          return (
            <ShiftWindows
              key={shift}
              shift={shift}
              detachmentId={detachmentId}
              initial={initial}
              rev={rev}
              sendRev={sendRev}
              onSavedRev={(r) => setKnownRev((k) => Math.max(k, r))}
              canEdit={canEdit}
            />
          )
        })}
      </CardContent>
    </Card>
  )
}

function ShiftWindows({
  shift, detachmentId, initial, rev, sendRev, onSavedRev, canEdit,
}: {
  shift: InspectionShift
  detachmentId: string
  initial: Row[]
  rev: number
  sendRev: number
  onSavedRev: (rev: number) => void
  canEdit: boolean
}) {
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()
  // The rows are a draft over the server's windows (useServerDrafts), and the concurrency token is the
  // detachment's round_windows_rev, so a refresh that brings different windows must reach the editor:
  // untouched rows follow the server, an unsaved edit is kept. Reconciled in place (no remount), so keyboard
  // focus survives the repaint. A stale save re-arms the reseed so the NEXT refresh shows the other admin's rows.
  const { draft, setField, armReseed } = useServerDrafts({ rows: initial }, rev)
  const rows = draft.rows
  const [dirty, setDirty] = useState(false)
  // The server rows (this shift) this unsaved draft started from. The rev is shared by both shifts and an
  // unrelated refresh advances it under a dirty draft, so the RPC alone cannot see that THIS shift's rows
  // moved; comparing against this baseline can.
  const serverKey = JSON.stringify(initial)
  const [base, setBase] = useState<string | null>(null)
  // An uncertain / rejected save can have LANDED: the draft stays dirty, and the refresh then moves serverKey to rows
  // that are exactly the draft. That is this admin's own write, not another admin's — so a draft that equals the
  // server's rows is already saved: not dirty, nothing to send, and never a conflict (the base/serverKey comparison
  // below would otherwise accuse them of editing over themselves).
  const rowsKey = (rs: Row[]) => rs.map((r) => `${r.round_no}|${r.start_time}|${r.end_time}`).join(';')
  const sameAsServer = rowsKey(rows) === rowsKey(initial)
  const isDirty = dirty && !sameAsServer

  const edit = (next: Row[]) => {
    if (!isDirty) setBase(serverKey)
    setField('rows', next)
    setDirty(true)
  }
  const complete = rows.filter((r) => r.start_time && r.end_time)
  const warnings = validateRoundWindows(complete.map((r) => ({ shift, ...r })))

  // replaceRoundWindows no longer revalidatePath: this handler is the one repaint. The replace is one
  // atomic RPC, so a returned error wrote nothing (x0) — except a stale conflict (repaints once so the other
  // admin's windows replace the draft) and an `uncertain` result (the replace may have landed with only the
  // response lost: repaints once); a rejection may follow a committed replace, so it repaints too. Both leave
  // the rows dirty so Save stays available. A NEXT_REDIRECT (expired session) is navigation, not a failed save.
  const save = () =>
    startTransition(async () => {
      if (sameAsServer) {
        // Already saved (the earlier save landed; the refresh brought it down): no write, no conflict.
        setDirty(false)
        setBase(null)
        return
      }
      if (base !== null && base !== serverKey) {
        // This shift's rows changed on the server under our unsaved draft (another admin; the refresh that
        // brought it also advanced the rev, so the RPC could not see it). Show theirs; nothing to repaint.
        toast.error('Another admin edited these round windows. Your view has been refreshed — check and save again.')
        setField('rows', initial)
        setDirty(false)
        setBase(null)
        return
      }
      let repaint = false
      try {
        const res = await replaceRoundWindows(detachmentId, shift, rows, sendRev)
        // The server answered: a connection-lost toast the user followed is stale. A returned error revalidated nothing, so a refresh owed by an
        // earlier rejected save (it may have committed) is repainted now; an ok result repaints below (bare, after a result).
        const refreshOwed = noteServerReached()
        if (res?.error) {
          toast.error(res.error)
          if (res.stale === true) { armReseed(); setDirty(false); setBase(null); repaint = true }
          // The replace may have landed (response lost) and returned before any repaint: repaint once, keep the
          // rows dirty so Save stays available. A definite refusal (no flag) wrote nothing: no refresh.
          else if (res.uncertain === true || refreshOwed) repaint = true
          return
        }
        if (typeof res?.rev === 'number') onSavedRev(res.rev)
        setDirty(false)
        setBase(null)
        toast.success(`${shift} windows saved`)
        repaint = true
      } catch (e) {
        if (isNextRedirect(e)) return // navigating away (expired session) — no toast, no refresh
        addBreadcrumbLazy('action.rejected', 'post-inspections:round-windows')
        toast.error(actionFailureText(e, SAVE_UNCERTAIN))
        repaint = !isSignedOutRejection(e) // signed out: the repaint is a session-less GET that lands on /login and loses the draft (#2066)
      } finally {
        // Awaited inside the open transition: `pending` is the only input lock, and the reseed would overwrite edits typed before the refresh lands (h34).
        if (repaint) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT, startTransition })
      }
    })

  return (
    <div>
      <h3 className="mb-2 text-sm font-semibold">{shift === 'DS' ? 'Day shift' : 'Night shift'}</h3>
      <div className="space-y-1.5">
        {rows.map((r, i) => (
          <div key={i} className="flex items-center gap-2 text-sm">
            <span className="w-16 shrink-0 text-xs text-muted-foreground">Round {r.round_no}</span>
            <input
              type="time"
              className={cn('h-8 rounded-md border bg-background px-2 text-base md:text-sm', TAP_MD)}
              value={r.start_time}
              disabled={!canEdit || pending}
              onChange={(e) => edit(rows.map((x, j) => (j === i ? { ...x, start_time: e.target.value } : x)))}
            />
            <span className="text-muted-foreground">–</span>
            <input
              type="time"
              className={cn('h-8 rounded-md border bg-background px-2 text-base md:text-sm', TAP_MD)}
              value={r.end_time}
              disabled={!canEdit || pending}
              onChange={(e) => edit(rows.map((x, j) => (j === i ? { ...x, end_time: e.target.value } : x)))}
            />
            {canEdit && (
              <Button
                size="icon" variant="ghost" className={cn('h-7 w-7 text-destructive', TAP_ICON_MD)} disabled={pending}
                aria-label={`Remove round ${r.round_no}`}
                onClick={() => edit(rows.filter((_, j) => j !== i).map((x, j) => ({ ...x, round_no: j + 1 })))}
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            )}
          </div>
        ))}
        {rows.length === 0 && <p className="text-sm text-muted-foreground">No windows set.</p>}
      </div>
      {warnings.length > 0 && (
        <ul className="mt-2 space-y-0.5 text-xs text-amber-600">
          {warnings.map((w) => <li key={w}>⚠ {w}</li>)}
        </ul>
      )}
      {canEdit && (
        <div className="mt-2 flex gap-2">
          <Button
            size="sm" variant="outline" className={TAP_MD} disabled={pending || rows.length >= 24}
            onClick={() => edit([...rows, { round_no: rows.length + 1, start_time: '', end_time: '' }])}
          >
            + Add round
          </Button>
          <Button
            size="sm"
            className={TAP_MD}
            disabled={pending || !isDirty || complete.length !== rows.length}
            onClick={save}
          >
            Save {shift} windows
          </Button>
        </div>
      )}
    </div>
  )
}
