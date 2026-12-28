'use client'

// The last-30-days sound-off history of the guard picked on a new-inspection form (McDonald's and Planet Sports).
// A list that did not load says so: it is never left loading, never shown under another guard, never shown as "none".
import { useCallback, useRef, useState } from 'react'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText } from '@/lib/ui/failure-text'

type Answer<Row> = { ok?: true; data?: Row[]; error?: string }
type Kind = 'missed' | 'incorrect'
type Settled<Row> = { rows: Row[]; failure: string | null }

export interface GuardHistoryList<Row> extends Settled<Row> {
  loading: boolean
}

const NOTHING: Settled<never> = { rows: [], failure: null }

function settle<Row>(answer: PromiseSettledResult<Answer<Row>>, kind: Kind): Settled<Row> {
  const fallback = `Couldn't load this guard's ${kind} sound-offs. Check your connection, then try again.`
  if (answer.status === 'rejected') {
    addBreadcrumbLazy('action.rejected', `sa-inspection:${kind}-soundoffs`)
    return { rows: [], failure: actionFailureText(answer.reason, fallback) }
  }
  if (!answer.value.ok) return { rows: [], failure: fallback }
  return { rows: answer.value.data ?? [], failure: null }
}

/** Pass the form's own two server actions (module-level functions, so `pick` and `retry` stay stable). */
export function useGuardSoundoffHistory<M, I>(
  getMissed: (guardId: string) => Promise<Answer<M>>,
  getIncorrect: (guardId: string) => Promise<Answer<I>>,
) {
  const [state, setState] = useState<{ loading: boolean; missed: Settled<M>; incorrect: Settled<I> }>(
    { loading: false, missed: NOTHING, incorrect: NOTHING },
  )
  const guardIdRef = useRef<string | null>(null)
  const latestRequest = useRef(0)   // only the newest pick may write: an earlier guard's late answer is dropped

  const load = useCallback(async () => {
    const guardId = guardIdRef.current
    const request = ++latestRequest.current
    setState({ loading: !!guardId, missed: NOTHING, incorrect: NOTHING })
    if (!guardId) return
    const [missed, incorrect] = await Promise.allSettled([getMissed(guardId), getIncorrect(guardId)])
    if (request !== latestRequest.current) return
    setState({ loading: false, missed: settle(missed, 'missed'), incorrect: settle(incorrect, 'incorrect') })
  }, [getMissed, getIncorrect])

  const pick = useCallback((g: { id: string | null }) => {
    guardIdRef.current = g.id
    void load()
  }, [load])

  const retry = useCallback(() => { void load() }, [load])

  const missed: GuardHistoryList<M> = { ...state.missed, loading: state.loading }
  const incorrect: GuardHistoryList<I> = { ...state.incorrect, loading: state.loading }
  return { missed, incorrect, pick, retry }
}
