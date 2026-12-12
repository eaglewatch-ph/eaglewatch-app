// components/admin/queue-page/QueueOptimisticContext.tsx
//
// Owns the optimistic move list + the single shared runner used by every
// single-row transition call site across the three queue consumers (spec §4.1).
//
// PRIMARY mechanism (Task 1 / §11.5 verified): a useOptimistic list over a
// constant [] base. A move exists ONLY while the transition that added it is
// pending. Because the refresh (useSafeRefresh: a ping probe, then router.refresh()) is awaited INSIDE the
// same startTransition, the transition stays pending until the fresh RSC payload has committed (success:
// the row has already moved in server data → seamless settle), until the probe finds the server unreachable
// (→ no refresh, the move reverts and a connection-lost toast shows) or until the action rejects (→ automatic
// revert). No manual reconcile bookkeeping. After a RETURNED result noteServerReached() runs, and a refresh
// an earlier rejected save owed is settled by the returned-error / quiet paths (house rule h34).
//
// Presentation-only (safety invariant §5.1): this file never writes. It only
// reorders pixels and fires failure toasts.
'use client'

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useOptimistic,
  useTransition,
  type ReactNode,
} from 'react'
import { toast } from 'sonner'
import type { OptimisticMove } from './optimistic-sections'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import type { TransitionResult } from './types'

/** A thunk that performs the real server action and returns a result we can
 *  normalize. We accept the broad shape every consumer already returns. */
type ActionThunk = () => Promise<{ ok?: boolean; error?: string; uncertain?: boolean; stale?: boolean; suppressErrorToast?: boolean } | { error?: string; uncertain?: boolean; stale?: boolean; suppressErrorToast?: boolean } | void>

export type QueueOptimisticApi = {
  /** The currently-pending optimistic moves (drives display-section derivation). */
  moves: OptimisticMove[]
  /**
   * Apply an optimistic move, run the action, and refresh on success — all in
   * ONE transition so the move holds through the RSC payload. Resolves with a
   * normalized TransitionResult so dialog callers can await it if they want.
   * Failure (ok:false / thrown) surfaces a single toast.error + auto-rollback. A REJECTED action, or a
   * returned `uncertain: true` refusal, may have landed, and a returned `stale: true` refusal means the row
   * on screen is out of date (someone else already decided it), so those also refresh once; a definite
   * returned refusal does not.
   *
   * NOTE: on success the promise resolves right after the safe refresh is
   * *started*, i.e. BEFORE its probe and the RSC refresh settle (the transition is still
   * pending then). This is deliberate — it's what lets reason-dialogs do
   * `await runOptimistic(...); close()` and close immediately (close-then-sync,
   * spec §3). Do NOT move `resolve` after the refresh "to be safe": that would
   * make the dialog hang open for the whole round-trip and defeat the UX.
   */
  runOptimistic: (move: OptimisticMove, action: ActionThunk) => Promise<TransitionResult>
}

const QueueOptimisticContext = createContext<QueueOptimisticApi | null>(null)

/** Returns the optimistic API, or null when no provider is mounted above
 *  (shared components then fall back to their legacy await-then-refresh path). */
export function useQueueOptimistic(): QueueOptimisticApi | null {
  return useContext(QueueOptimisticContext)
}

function normalize(r: Awaited<ReturnType<ActionThunk>>): TransitionResult {
  const uncertain = r && typeof r === 'object' && (r as { uncertain?: boolean }).uncertain === true ? { uncertain: true as const } : {}
  const stale = r && typeof r === 'object' && (r as { stale?: boolean }).stale === true ? { stale: true as const } : {}
  if (r && typeof r === 'object' && 'ok' in r) {
    return r.ok ? { ok: true } : { ok: false, error: (r as { error?: string }).error ?? 'Action failed', ...uncertain, ...stale }
  }
  // Shapes like { error?: string } (Manpower Deviation reviewSingle): no error key = success.
  const err = r && typeof r === 'object' ? (r as { error?: string }).error : undefined
  return err ? { ok: false, error: err, ...uncertain, ...stale } : { ok: true }
}

export function QueueOptimisticProvider({ children }: { children: ReactNode }) {
  const safeRefresh = useSafeRefresh()
  const [, startTransition] = useTransition()
  const [moves, addMove] = useOptimistic<OptimisticMove[], OptimisticMove>(
    [],
    (state, m) => [...state, m],
  )

  const runOptimistic = useCallback(
    (move: OptimisticMove, action: ActionThunk): Promise<TransitionResult> => {
      return new Promise<TransitionResult>((resolve) => {
        startTransition(async () => {
          addMove(move)
          let result: TransitionResult
          let quiet = false
          let redirected = false
          // True once the action RETURNED (any result): the server answered, so the connection-lost toast is stale and a refresh an earlier
          // rejected save owed can be settled. Never set by a rejection.
          let reached = false
          try {
            const raw = await action()
            reached = true
            // `suppressErrorToast`: the caller already owns the message (the store-closed prompt / its long toast), so
            // this failure is quiet like a redirect: no toast, no refresh, the optimistic move just rolls back.
            quiet = !!raw && typeof raw === 'object' && (raw as { suppressErrorToast?: boolean }).suppressErrorToast === true
            result = normalize(raw)
          } catch (e) {
            if (isNextRedirect(e)) {
              // Navigation is already in progress: no toast, no refresh. The promise must still settle, so
              // callers awaiting it are not left hanging. `{ ok: false, error: '' }` is the quiet value: every
              // caller either ignores a failed result, treats an empty error as no message to show (the audit
              // dialog, the deviation approve/deny inline error), or has no onError under the provider; none
              // runs a success path (a bare `ok: true` would fire e.g. the movement resubmit warning toast).
              quiet = true
              redirected = true
              result = { ok: false, error: '' }
            } else {
              // The call itself rejected (network drop, deploy, redacted server throw): the change may have
              // landed. The provider does not know the verb, so the sentence is generic.
              addBreadcrumbLazy('action.rejected', 'queue:optimistic')
              // A signed-out rejection wrote nothing, and the re-read would redirect to /login (the page must stay put): not uncertain.
              result = {
                ok: false,
                error: actionFailureText(e, maybeDoneText('That change', 'saved')),
                ...(isSignedOutRejection(e) ? {} : { uncertain: true as const }),
              }
            }
          }
          const owed = reached ? noteServerReached() : false
          let refreshing: Promise<unknown> | null = null
          if (redirected) {
            // navigation in progress: nothing to show, nothing to refresh
          } else if (quiet) {
            // nothing to show; the optimistic move rolls back when this transition ends. A refresh an earlier rejected save owed still runs.
            if (owed) refreshing = safeRefresh()
          } else if (result.ok) {
            // Stays pending through the probe + RSC fetch → the move settles onto fresh
            // server data with no flicker (§11.5). A dead connection skips the refresh (no hard reload) and toasts.
            refreshing = safeRefresh()
          } else {
            toast.error(result.error, { duration: 5000 })
            // Rejected or uncertain (may have landed), stale (the row on screen is out of date: someone else already decided it), or a refresh
            // an earlier rejected save owed: repaint once so fresh server data shows the truth (inside the transition, so the optimistic move
            // holds until the decision, then drops). A definite refusal that owes nothing and is not stale changed nothing, so it does not refresh.
            if (result.uncertain || result.stale || owed) refreshing = safeRefresh()
          }
          // Resolve BEFORE the probe / refresh settles (dialogs close at once), but keep the transition open until it has.
          resolve(result)
          if (refreshing) await refreshing
        })
      })
    },
    [safeRefresh, addMove],
  )

  const value = useMemo<QueueOptimisticApi>(() => ({ moves, runOptimistic }), [moves, runOptimistic])

  return <QueueOptimisticContext.Provider value={value}>{children}</QueueOptimisticContext.Provider>
}
