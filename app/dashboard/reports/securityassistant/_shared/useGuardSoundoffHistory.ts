'use client'

// The last-30-days sound-off history of the guard picked on a new-inspection form (McDonald's and Planet Sports).
// A list that did not load says so: it is never left loading, never shown under another guard, never shown as "none".
// Each list is a plain `fetch` that can be ABORTED, deliberately not a Server Action: Next runs actions through one client
// queue, so a hung lookup would hold up the other list, Try again and the form's own Submit.
import { useCallback, useEffect, useRef, useState } from 'react'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText } from '@/lib/ui/failure-text'
import { SIGNED_OUT_BODY } from '@/lib/auth/signed-out'
import type { GuardIncorrectSoundoffRow, GuardMissedSoundoffRow, GuardSoundoffKind } from '@/lib/sa-inspections/guard-soundoff-history'

type Answer<Row> = { ok?: true; data?: Row[]; error?: string }

export const SOUNDOFF_HISTORY_TIMEOUT_MS = 15_000

export interface GuardHistoryList<Row> {
  rows: Row[]
  loading: boolean
  failure: string | null
  /** No linked guard (none picked, cleared, or a typed name): nothing was looked up. */
  noGuard?: true
}

const NOT_LOOKED_UP: GuardHistoryList<never> = { rows: [], loading: false, failure: null, noGuard: true }
const LOADING: GuardHistoryList<never> = { rows: [], loading: true, failure: null }

async function fetchHistory<Row>(guardId: string, kind: GuardSoundoffKind, signal: AbortSignal): Promise<Answer<Row>> {
  const res = await fetch(`/api/sa-inspections/guard-soundoffs?${new URLSearchParams({ guardId, kind })}`, {
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'manual',
    signal,
  })
  // Signed out: the route's 401, or middleware's redirect to /login before the route is reached (never followed).
  if (res.type === 'opaqueredirect' || res.status === 401) throw new Error(SIGNED_OUT_BODY)
  if (!res.ok) return {}
  return res.json()
}

function settle<Row>(answer: PromiseSettledResult<Answer<Row>>, kind: GuardSoundoffKind): GuardHistoryList<Row> {
  const fallback = `Couldn't load this guard's ${kind} sound-offs. Check your connection, then try again.`
  if (answer.status === 'rejected') {
    addBreadcrumbLazy('action.rejected', `sa-inspection:${kind}-soundoffs`)
    return { rows: [], loading: false, failure: actionFailureText(answer.reason, fallback) }
  }
  if (!answer.value.ok) return { rows: [], loading: false, failure: fallback }
  return { rows: answer.value.data ?? [], loading: false, failure: null }
}

export function useGuardSoundoffHistory() {
  const [missed, setMissed] = useState<GuardHistoryList<GuardMissedSoundoffRow>>(NOT_LOOKED_UP)
  const [incorrect, setIncorrect] = useState<GuardHistoryList<GuardIncorrectSoundoffRow>>(NOT_LOOKED_UP)
  const guardIdRef = useRef<string | null>(null)
  // The request in flight (or last made) for each list. Only it may write: a superseded one is aborted and ignored.
  const requests = useRef<Partial<Record<GuardSoundoffKind, AbortController>>>({})

  const abortAll = useCallback(() => {
    const { missed: a, incorrect: b } = requests.current
    requests.current = {}
    a?.abort()
    b?.abort()
  }, [])

  useEffect(() => abortAll, [abortAll])

  const load = useCallback(async <Row,>(guardId: string, kind: GuardSoundoffKind, set: (list: GuardHistoryList<Row>) => void) => {
    requests.current[kind]?.abort()
    const ac = new AbortController()
    requests.current[kind] = ac
    const timer = setTimeout(() => ac.abort(), SOUNDOFF_HISTORY_TIMEOUT_MS)
    set(LOADING)
    const [answer] = await Promise.allSettled([fetchHistory<Row>(guardId, kind, ac.signal)])
    clearTimeout(timer)
    if (requests.current[kind] === ac) set(settle(answer, kind))
  }, [])

  const pick = useCallback((g: { id: string | null }) => {
    abortAll()
    guardIdRef.current = g.id
    if (!g.id) {
      setMissed(NOT_LOOKED_UP)
      setIncorrect(NOT_LOOKED_UP)
      return
    }
    void load(g.id, 'missed', setMissed)
    void load(g.id, 'incorrect', setIncorrect)
  }, [abortAll, load])

  // Only what did not load is asked for again; a loaded list keeps its rows.
  const retry = useCallback(() => {
    const guardId = guardIdRef.current
    if (!guardId) return
    if (missed.failure) void load(guardId, 'missed', setMissed)
    if (incorrect.failure) void load(guardId, 'incorrect', setIncorrect)
  }, [missed.failure, incorrect.failure, load])

  return { missed, incorrect, pick, retry }
}
