'use client'

// The last-30-days sound-off history of the guard picked on a new-inspection form (McDonald's and Planet Sports).
// A list that did not load says so: it is never left loading, never shown under another guard, never shown as "none".
import { useCallback, useRef, useState } from 'react'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText } from '@/lib/ui/failure-text'

type Answer<Row> = { ok?: true; data?: Row[]; error?: string }
type Kind = 'missed' | 'incorrect'

export interface GuardHistoryList<Row> {
  rows: Row[]
  loading: boolean
  failure: string | null
  /** No linked guard (none picked, cleared, or a typed name): nothing was looked up. */
  noGuard?: true
}

const NOT_LOOKED_UP: GuardHistoryList<never> = { rows: [], loading: false, failure: null, noGuard: true }
const LOADING: GuardHistoryList<never> = { rows: [], loading: true, failure: null }

function settle<Row>(answer: PromiseSettledResult<Answer<Row>>, kind: Kind): GuardHistoryList<Row> {
  const fallback = `Couldn't load this guard's ${kind} sound-offs. Check your connection, then try again.`
  if (answer.status === 'rejected') {
    addBreadcrumbLazy('action.rejected', `sa-inspection:${kind}-soundoffs`)
    return { rows: [], loading: false, failure: actionFailureText(answer.reason, fallback) }
  }
  if (!answer.value.ok) return { rows: [], loading: false, failure: fallback }
  return { rows: answer.value.data ?? [], loading: false, failure: null }
}

/** Pass the form's own two server actions (module-level functions, so `pick` stays stable). */
export function useGuardSoundoffHistory<M, I>(
  getMissed: (guardId: string) => Promise<Answer<M>>,
  getIncorrect: (guardId: string) => Promise<Answer<I>>,
) {
  const [missed, setMissed] = useState<GuardHistoryList<M>>(NOT_LOOKED_UP)
  const [incorrect, setIncorrect] = useState<GuardHistoryList<I>>(NOT_LOOKED_UP)
  const guardIdRef = useRef<string | null>(null)
  const latestPick = useRef(0)   // only the newest pick may write: an earlier guard's late answer is dropped

  const loadMissed = useCallback(async (guardId: string) => {
    const pickNo = latestPick.current
    setMissed(LOADING)
    const [answer] = await Promise.allSettled([getMissed(guardId)])
    if (pickNo === latestPick.current) setMissed(settle(answer, 'missed'))
  }, [getMissed])

  const loadIncorrect = useCallback(async (guardId: string) => {
    const pickNo = latestPick.current
    setIncorrect(LOADING)
    const [answer] = await Promise.allSettled([getIncorrect(guardId)])
    if (pickNo === latestPick.current) setIncorrect(settle(answer, 'incorrect'))
  }, [getIncorrect])

  const pick = useCallback((g: { id: string | null }) => {
    latestPick.current++
    guardIdRef.current = g.id
    if (!g.id) {
      setMissed(NOT_LOOKED_UP)
      setIncorrect(NOT_LOOKED_UP)
      return
    }
    void loadMissed(g.id)
    void loadIncorrect(g.id)
  }, [loadMissed, loadIncorrect])

  // Only what did not load is asked for again; a loaded list keeps its rows.
  const retry = useCallback(() => {
    const guardId = guardIdRef.current
    if (!guardId) return
    if (missed.failure) void loadMissed(guardId)
    if (incorrect.failure) void loadIncorrect(guardId)
  }, [missed.failure, incorrect.failure, loadMissed, loadIncorrect])

  return { missed, incorrect, pick, retry }
}
