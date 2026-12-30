'use client'

// Ticking several cases at once, then approving them or returning them to the SA with one note. What is ticked is a map of exact days and versions;
// the bar, the confirm and the call all come from one list derived from it and the rows on screen. The confirm keeps the list it opened with.
// The return's note lives here (never stored or logged) until a run returned every case or the approver clears it: no failure drops it.
import { useCallback, useState } from 'react'
import { approveSevenDayCases, returnSevenDayCases } from '@/lib/seven-day/actions'
import { isValidReasonText } from '@/lib/seven-day/presets'
import type { SevenDayCaseResult, SevenDayDay, SevenDayWriteRow } from '@/lib/seven-day/types'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import type { WriteDone } from '../helpers'
import { selectedCases, type BulkItem, type Ticks, type WaitingRow } from './model'

export type BulkRefusal = { caseKey: string; guardName: string; error: string }

export type BulkAction = 'approve' | 'return'
/** The open confirm: what it does, the list it opened with, and (a return only) why its last try brought nothing back. */
export type BulkConfirm = { action: BulkAction; items: BulkItem[]; error: string | null }

/** What the last run did, kept in page state: it survives the page's re-render and the rows leaving the list. */
export type BulkOutcome = {
  action: BulkAction
  /** Cases approved, or returned. */
  done: number
  refused: BulkRefusal[]
  unknown: number
  notTried: number
  /** Set instead of the counts when nothing came back to count. */
  failure: string | null
}

const NOTHING: Omit<BulkOutcome, 'action'> = { done: 0, refused: [], unknown: 0, notTried: 0, failure: null }

export const unconfirmedText = (n: number): string => `We could not confirm ${n}. The list has been refreshed: check it before trying again.`
/** The call itself rejected: whether the list could be re-read is not known here, so it must not say it was. */
const lostAnswerText = (n: number): string => `We could not confirm ${n}. Reload the page and check the list before trying again.`
/** A return does not send the approver to a reload first: that would drop the typed note. */
const lostReturnText = (n: number): string => `We could not confirm ${n}. Check the list before trying again. Your note is kept until this page is reloaded.`

/** The outcome to show, and the days to untick: everything sent except what was never tried. */
function readResults({ action, items }: BulkConfirm, results: readonly SevenDayCaseResult<'approved' | 'returned'>[]): { outcome: BulkOutcome; saved: SevenDayWriteRow[]; untick: SevenDayDay[] } {
  const outcome: BulkOutcome = { ...NOTHING, action, refused: [] }
  const saved: SevenDayWriteRow[] = []
  const untick: SevenDayDay[] = []
  items.forEach((item, i) => {
    const result = results[i] ?? { outcome: 'unknown' as const }
    if (result.outcome === 'not_tried') {
      outcome.notTried++
      return
    }
    untick.push(...item.days)
    if (result.outcome === 'approved' || result.outcome === 'returned') {
      outcome.done++
      saved.push(...result.rows)
    } else if (result.outcome === 'refused') outcome.refused.push({ caseKey: item.caseKey, guardName: item.guardName, error: result.error })
    else outcome.unknown++
  })
  return { outcome, saved, untick }
}

export function useBulkApprove({ rows, viewerId, excluded, onDone }: {
  rows: readonly WaitingRow[]
  viewerId: string
  excluded: ReadonlySet<string>
  onDone: (done: WriteDone) => void
}) {
  const safeRefresh = useSafeRefresh()
  const [ticks, setTicks] = useState<Ticks>(() => new Map())
  const [frozen, setFrozen] = useState<BulkConfirm | null>(null)
  const [note, setNote] = useState('')
  const [running, setRunning] = useState(false)
  const [outcome, setOutcome] = useState<BulkOutcome | null>(null)
  const selection = selectedCases(rows, ticks, viewerId, excluded)

  const tick = useCallback((days: readonly SevenDayDay[], on: boolean) => {
    setTicks((prev) => {
      const next = new Map(prev)
      for (const d of days) {
        if (on) next.set(d.id, d.version)
        else next.delete(d.id)
      }
      return next
    })
  }, [])

  // True when a day the confirm lists is no longer what would be sent. Not read once the run started: its own answer changes the list.
  const current = new Map(selection.flatMap((item) => item.days.map((d) => [d.id, d.version] as const)))
  const changed = !running && !!frozen?.items.some((item) => item.days.some((d) => current.get(d.id) !== d.version))

  async function run() {
    const sent = frozen
    if (!sent || running || changed) return
    const returning = sent.action === 'return'
    if (returning && !isValidReasonText(note)) return
    const count = sent.items.length
    const nothing: BulkOutcome = { ...NOTHING, action: sent.action }
    // A return has a typed note on screen: a refresh that cannot run says the note is still there.
    const refreshOptions = returning ? { message: UNSAVED_EDITS_TOAST_TEXT } : undefined
    // A return that brought nothing back keeps its dialog open, with the note and this.
    let error: string | null = null
    setRunning(true)
    setOutcome(null)
    setFrozen({ ...sent, error: null })
    try {
      const cases = sent.items.map((item) => ({ ids: item.days.map((d) => d.id), versions: item.days.map((d) => d.version) }))
      const r = returning ? await returnSevenDayCases(cases, note) : await approveSevenDayCases(cases)
      // The server answered. A returned error revalidated nothing, so a refresh an earlier lost run left owed runs here.
      const owed = noteServerReached()
      if ('error' in r) {
        setOutcome({ ...nothing, failure: r.error })
        if (returning) error = r.error
        if (owed) void safeRefresh(refreshOptions)
      } else {
        const read = readResults(sent, r.data)
        if (read.saved.length) onDone({ kind: 'days', rows: read.saved })
        tick(read.untick, false)
        setOutcome(read.outcome)
        if (returning && read.outcome.done === count) setNote('')
      }
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', returning ? 'seven-day:return-cases' : 'seven-day:approve-cases')
      // The answer was lost: any of the sent cases may have been saved, so none stays ticked and nothing retries by itself.
      setTicks(new Map())
      const failure = actionFailureText(e, returning ? lostReturnText(count) : lostAnswerText(count))
      setOutcome({ ...nothing, failure })
      if (returning) error = failure
      if (!isSignedOutRejection(e)) void safeRefresh(refreshOptions)
    }
    setRunning(false)
    setFrozen(error ? { ...sent, error } : null)
  }

  return {
    ticks,
    tick,
    selection,
    clear: () => setTicks(new Map()),
    frozen,
    note,
    setNote,
    open: (action: BulkAction) => setFrozen({ action, items: selection, error: null }),
    close: () => setFrozen(null),
    running,
    changed,
    run,
    outcome,
    dismissOutcome: () => setOutcome(null),
  }
}
