'use client'

// Ticking and approving several cases at once. What is ticked is a map of exact days and versions; the bar, the confirm and the call all come
// from one list derived from it and the rows on screen. The confirm keeps the list it opened with.
import { useCallback, useState } from 'react'
import { approveSevenDayCases } from '@/lib/seven-day/actions'
import type { SevenDayApproveCaseResult, SevenDayDay, SevenDayWriteRow } from '@/lib/seven-day/types'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import type { WriteDone } from '../helpers'
import { selectedCases, type BulkItem, type Ticks, type WaitingRow } from './model'

export type BulkRefusal = { caseKey: string; guardName: string; error: string }

/** What the last run did, kept in page state: it survives the page's re-render and the rows leaving the list. */
export type BulkOutcome = {
  approved: number
  refused: BulkRefusal[]
  unknown: number
  notTried: number
  /** Set instead of the counts when nothing came back to count. */
  failure: string | null
}

const NOTHING: BulkOutcome = { approved: 0, refused: [], unknown: 0, notTried: 0, failure: null }

export const unconfirmedText = (n: number): string => `We could not confirm ${n}. The list has been refreshed: check it before trying again.`
/** The call itself rejected: whether the list could be re-read is not known here, so it must not say it was. */
const lostAnswerText = (n: number): string => `We could not confirm ${n}. Reload the page and check the list before trying again.`

/** The outcome to show, and the days to untick: everything sent except what was never tried. */
function readResults(sent: readonly BulkItem[], results: readonly SevenDayApproveCaseResult[]): { outcome: BulkOutcome; approved: SevenDayWriteRow[]; untick: SevenDayDay[] } {
  const outcome: BulkOutcome = { ...NOTHING, refused: [] }
  const approved: SevenDayWriteRow[] = []
  const untick: SevenDayDay[] = []
  sent.forEach((item, i) => {
    const result = results[i] ?? { outcome: 'unknown' as const }
    if (result.outcome === 'not_tried') {
      outcome.notTried++
      return
    }
    untick.push(...item.days)
    if (result.outcome === 'approved') {
      outcome.approved++
      approved.push(...result.rows)
    } else if (result.outcome === 'refused') outcome.refused.push({ caseKey: item.caseKey, guardName: item.guardName, error: result.error })
    else outcome.unknown++
  })
  return { outcome, approved, untick }
}

export function useBulkApprove({ rows, viewerId, excluded, onDone }: {
  rows: readonly WaitingRow[]
  viewerId: string
  excluded: ReadonlySet<string>
  onDone: (done: WriteDone) => void
}) {
  const safeRefresh = useSafeRefresh()
  const [ticks, setTicks] = useState<Ticks>(() => new Map())
  const [frozen, setFrozen] = useState<BulkItem[] | null>(null)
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
  const changed = !running && !!frozen?.some((item) => item.days.some((d) => current.get(d.id) !== d.version))

  async function run() {
    const sent = frozen
    if (!sent || running || changed) return
    setRunning(true)
    setOutcome(null)
    try {
      const r = await approveSevenDayCases(sent.map((item) => ({ ids: item.days.map((d) => d.id), versions: item.days.map((d) => d.version) })))
      // The server answered. A returned error revalidated nothing, so a refresh an earlier lost run left owed runs here.
      const owed = noteServerReached()
      if ('error' in r) {
        setOutcome({ ...NOTHING, failure: r.error })
        if (owed) void safeRefresh()
      } else {
        const read = readResults(sent, r.data)
        if (read.approved.length) onDone({ kind: 'days', rows: read.approved })
        tick(read.untick, false)
        setOutcome(read.outcome)
      }
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'seven-day:approve-cases')
      // The answer was lost: any of the sent cases may have been saved, so none stays ticked and nothing retries by itself.
      setTicks(new Map())
      setOutcome({ ...NOTHING, failure: actionFailureText(e, lostAnswerText(sent.length)) })
      if (!isSignedOutRejection(e)) void safeRefresh()
    }
    setRunning(false)
    setFrozen(null)
  }

  return {
    ticks,
    tick,
    selection,
    clear: () => setTicks(new Map()),
    frozen,
    open: () => setFrozen(selection),
    close: () => setFrozen(null),
    running,
    changed,
    run,
    outcome,
    dismissOutcome: () => setOutcome(null),
  }
}
