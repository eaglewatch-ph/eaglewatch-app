'use client'

// app/dashboard/reports/admin/sa-payroll/corrections/CorrectionsLive.tsx
//
// Keeps the Corrections page fresh while a reviewer leaves it open. A light server action returns the ids of the WAITING requests; when
// the set changed under the reviewer, the page re-renders ONCE (router.refresh), so a request an SA just sent appears without a manual
// reload. Hard rule h19: the loop is startBackoffPoll (a rejecting server action backs off and is reported once), never a hand-written timer.
//
// Never fight the reviewer's hands: a list that has an Approve / Reject form open, an action in flight, the Retry dialog or the Cancel
// confirm open calls useHoldAutoRefresh(true). While any hold is active the change is only remembered; releasing the last hold refreshes
// once. The reviewer's OWN decisions are reported with useNoteDecided: CorrectionRequests removes a decided card locally on purpose (the
// page runs up to 20 strict previews per render), so they are not "a change".
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, type ReactNode } from 'react'
import { startBackoffPoll } from '@/lib/ui/backoff-poll'
import { POLL_BASE_MS } from '@/lib/ui/poll-health'
import { captureExceptionLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { waitingChanged, waitingKey } from '@/lib/sa-payroll/corrections/waiting-signal'
import { readWaitingRequestIds } from '@/app/dashboard/reports/admin/sa-payroll/correction-actions'

type Live = { hold: () => () => void; decided: (id: string) => void }
const LiveContext = createContext<Live | null>(null)

/** While `active`, the page will not refresh itself. A no-op outside <CorrectionsLive>. */
export function useHoldAutoRefresh(active: boolean): void {
  const live = useContext(LiveContext)
  useEffect(() => {
    if (!live || !active) return
    return live.hold()
  }, [live, active])
}

/** Report an id this tab just decided, so the poll does not treat it as someone else's change. A no-op outside <CorrectionsLive>. */
export function useNoteDecided(): (id: string) => void {
  const live = useContext(LiveContext)
  return useCallback((id: string) => { live?.decided(id) }, [live])
}

export default function CorrectionsLive({ initialIds, children }: { initialIds: string[] | null; children: ReactNode }) {
  const safeRefresh = useSafeRefresh()
  const idsRef = useRef(initialIds)
  idsRef.current = initialIds
  const known = useRef<string[] | null>(initialIds)
  const server = useRef<string[] | null>(null)
  const decidedHere = useRef<Set<string>>(new Set())
  const holds = useRef(0)
  const refreshedFor = useRef<string | null>(null)
  const alive = useRef(true)   // false once unmounted: a child's late hold release must not refresh whatever route the reviewer moved to

  // New server data (the refresh we asked for, or any other revalidation) becomes the new baseline.
  const initialKey = initialIds ? waitingKey(initialIds) : null
  useEffect(() => {
    known.current = idsRef.current
    decidedHere.current = new Set()
    refreshedFor.current = null
  }, [initialKey])

  const maybeRefresh = useCallback(() => {
    if (!alive.current || holds.current > 0 || known.current === null || server.current === null) return
    if (!waitingChanged({ known: known.current, server: server.current, decidedHere: decidedHere.current })) return
    const key = waitingKey(server.current)
    if (refreshedFor.current === key) return   // one refresh per distinct change
    refreshedFor.current = key
    // A background repaint: no connection toast, no online retry. When the server is down it does nothing, so the marker is cleared and the next
    // poll with the same ids tries again.
    void safeRefresh({ silent: true }).then((res) => { if (res !== 'refreshed' && refreshedFor.current === key) refreshedFor.current = null })
  }, [safeRefresh])

  useEffect(() => {
    let cancelled = false
    alive.current = true
    const stop = startBackoffPoll({
      baseMs: POLL_BASE_MS,
      run: async () => {
        const r = await readWaitingRequestIds()
        if (cancelled) return   // an answer after unmount must not consume a recovery another instance still owes
        // The server answered: a stale connection-lost toast goes, and a recovery refresh owed by a rejected card action still runs. The poll
        // read revalidates nothing, so that refresh runs on every path (non-silent, like the other owed sites: a failed probe re-arms Retry).
        const owed = noteServerReached()
        if ('error' in r) {
          if (owed) void safeRefresh()
          throw new Error('waiting-requests poll failed')   // constant text; folds into the backoff
        }
        server.current = r.ids
        if (known.current === null) known.current = r.ids                  // the page's own read failed: adopt this one silently
        maybeRefresh()
        if (owed) void safeRefresh()
      },
      onFirstFailure: (err) => { void captureExceptionLazy(err, { level: 'warning', tags: { poll_failure: 'corrections-waiting' } }) },
    })
    return () => { cancelled = true; alive.current = false; stop() }
  }, [maybeRefresh, safeRefresh])

  const value = useMemo<Live>(() => ({
    hold: () => {
      holds.current += 1
      let released = false
      return () => {
        if (released) return
        released = true
        holds.current -= 1
        maybeRefresh()
      }
    },
    decided: (id) => { decidedHere.current.add(id) },
  }), [maybeRefresh])

  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>
}
