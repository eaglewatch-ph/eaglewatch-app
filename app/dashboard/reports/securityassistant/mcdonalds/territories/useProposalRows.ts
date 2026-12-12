'use client'

// The proposal editor's row state (PR B). The page hands in the selected proposal's rows (server truth); every per-click
// write goes through here so the rules for a burst of edits live in one place:
//   - h22: paint from the action's own result first (local rows), never wait for a refresh;
//   - h21: each write passes `{ revalidate: false }`, and ONE `revalidateTerritories()` runs when the burst has settled
//     (SETTLE_MS after the last write finished, or on unmount), never paired with `router.refresh()`;
//   - per-row busy state (a Set of store ids), never a transition around write + refresh;
//   - h34: a REJECTED call (network drop, deploy) shows fixed text, leaves a breadcrumb and refreshes once.
import { useCallback, useEffect, useRef, useState } from 'react'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import type { ProposalRow } from '@/lib/sa-territories/proposals'
import {
  clearProposalRows,
  rebaseProposalRows,
  revalidateTerritories,
  setProposalRow,
} from './actions'

/** How long after the last write finished the single batched revalidation runs. */
export const SETTLE_MS = 800

/** Busy key for a whole-proposal operation (rebase, remove ineligible rows). */
export const PANEL_BUSY = '*'

export type RowTarget = { employeeId: string } | { label: string }

export interface EditorError {
  /** The store the error belongs to, or null for a proposal-level operation. */
  detachmentId: string | null
  message: string
}

export interface RebaseSummary {
  rebased: number
  /** Rebased rows that now propose their store's current SA, as the rebase counted them; null from a pre-migration function. */
  noChange: number | null
  ineligible: number
  needsReview: number
  /** The proposal's rows read back after the rebase, or null when the read-back failed. */
  rows: ProposalRow[] | null
}

function upsertRow(rows: readonly ProposalRow[], row: ProposalRow): ProposalRow[] {
  return [...rows.filter((r) => r.detachmentId !== row.detachmentId), row]
}

/**
 * `selected` must keep its identity between renders (it is the page payload): a new object means fresh server data.
 * `shownId` is the proposal the panel SHOWS (it adopts a chosen proposal before the navigation lands); while it differs from
 * the one whose rows are loaded, every write is refused, so a click can never change the proposal that is no longer shown (R1-B2).
 * Omit it when there is no such lag.
 */
export function useProposalRows(selected: { proposal: { id: string }; rows: ProposalRow[] } | null, shownId?: string | null) {
  const safeRefresh = useSafeRefresh()
  const [rows, setRows] = useState<ProposalRow[]>(selected?.rows ?? [])
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set())
  const [error, setError] = useState<EditorError | null>(null)

  // Adopt a fresh server payload (a new proposal selected, or the batched revalidation landing) unless a write is in
  // flight: its result is newer than what the server sent, and the next settle brings the two back together.
  const [seen, setSeen] = useState(selected)
  if (selected !== seen && busy.size === 0) {
    setSeen(selected)
    setRows(selected?.rows ?? [])
    setError(null)
  }

  const proposalIdRef = useRef<string | null>(selected?.proposal.id ?? null)
  useEffect(() => {
    proposalIdRef.current = selected?.proposal.id ?? null
  }, [selected?.proposal.id])

  const shownIdRef = useRef(shownId)
  useEffect(() => {
    shownIdRef.current = shownId
  }, [shownId])

  // ---- one batched revalidation per burst ------------------------------------------------------------------------
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pending = useRef(false)
  const flush = useCallback(() => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    if (!pending.current) return
    pending.current = false
    revalidateTerritories().catch(() => addBreadcrumbLazy('action.rejected', 'sa-territories:revalidate'))
  }, [])
  const schedule = useCallback(() => {
    pending.current = true
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(flush, SETTLE_MS)
  }, [flush])
  const cancelRevalidate = useCallback(() => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    pending.current = false
  }, [])
  // Leaving the page inside the settle window still owes the revalidation (Back must show the edit).
  useEffect(() => flush, [flush])

  const mark = useCallback((key: string, on: boolean) => {
    setBusy((prev) => {
      const next = new Set(prev)
      if (on) next.add(key)
      else next.delete(key)
      return next
    })
  }, [])

  /** Shared wrapper: busy flag, fixed rejection text + breadcrumb + ONE refresh. Resolves to the payload, or null. */
  const run = useCallback(
    async <T>(
      key: string,
      scope: string | null,
      action: string,
      verb: string,
      done: string,
      call: (proposalId: string) => Promise<{ ok: true; data: T } | { error: string }>,
      paint: (data: T) => void,
      expectProposalId?: string,
    ): Promise<T | null> => {
      const proposalId = proposalIdRef.current
      if (!proposalId) return null
      if (shownIdRef.current !== undefined && shownIdRef.current !== proposalId) return null
      // A batch pinned to one proposal never lands in another: the ref follows the selection, the batch's id does not.
      if (expectProposalId !== undefined && expectProposalId !== proposalId) return null
      mark(key, true)
      setError(null)
      try {
        const res = await call(proposalId)
        // The server answered. An ok write schedules the burst's one batched revalidation; a returned error revalidates nothing, so a refresh
        // owed from an earlier rejection runs now.
        const reached = noteServerReached()
        if ('error' in res) {
          if (reached) void safeRefresh()
          setError({ detachmentId: scope, message: res.error })
          return null
        }
        // A different proposal may have been selected while the write was in flight: never paint into that one.
        if (proposalIdRef.current === proposalId) paint(res.data)
        schedule()
        return res.data
      } catch (e) {
        if (isNextRedirect(e)) return null // navigating away: no message
        addBreadcrumbLazy('action.rejected', `sa-territories:${action}`)
        // The call itself rejected: the write may have landed with only the response lost. One refresh re-reads the
        // truth, so the batched revalidation (which would be a second render) is dropped.
        cancelRevalidate()
        setError({ detachmentId: scope, message: actionFailureText(e, maybeDoneText(verb, done)) })
        if (!isSignedOutRejection(e)) void safeRefresh()
        return null
      } finally {
        mark(key, false)
      }
    },
    [mark, schedule, cancelRevalidate, safeRefresh],
  )

  /** True while `proposalId` is still the proposal whose rows this hook holds (a batch stops when it is not). */
  const isCurrent = useCallback((proposalId: string | null) => proposalIdRef.current === proposalId, [])

  /**
   * Moves one store to an SA (or an SA label). Resolves true when saved. `expectProposalId` pins the write to the
   * proposal a batch started in: if the selection moved on, nothing is written and it resolves false.
   */
  const setRow = useCallback(
    async (detachmentId: string, target: RowTarget, expectProposalId?: string): Promise<boolean> => {
      const out = await run(
        detachmentId,
        detachmentId,
        'set_row',
        'Saving the move',
        'saved',
        (proposalId) =>
          setProposalRow(
            {
              proposalId,
              detachmentId,
              employeeId: 'employeeId' in target ? target.employeeId : null,
              label: 'label' in target ? target.label : null,
            },
            { revalidate: false },
          ),
        (data) => setRows((prev) => upsertRow(prev, data.row)),
        expectProposalId,
      )
      return out !== null
    },
    [run],
  )

  /** "Revert to current" / "remove N ineligible rows": drops the moves of the given stores. */
  const revert = useCallback(
    async (detachmentIds: readonly string[], scope: string | null): Promise<boolean> => {
      const ids = [...detachmentIds]
      const out = await run(
        scope ?? PANEL_BUSY,
        scope,
        'clear_rows',
        'Removing the change',
        'removed',
        (proposalId) => clearProposalRows({ proposalId, detachmentIds: ids }, { revalidate: false }),
        () => {
          const drop = new Set(ids)
          setRows((prev) => prev.filter((r) => !drop.has(r.detachmentId)))
        },
      )
      return out !== null
    },
    [run],
  )

  /** Refreshes the stale rows' bases. Resolves to what the server reported, or null when it failed. */
  const rebase = useCallback(async (): Promise<RebaseSummary | null> => {
    const out = await run(
      PANEL_BUSY,
      null,
      'rebase',
      'Rebase',
      'done',
      (proposalId) => rebaseProposalRows({ proposalId }, { revalidate: false }),
      (data) => {
        if (data.rows) setRows(data.rows)
      },
    )
    if (!out) return null
    // No read-back rows: the local rows would keep stale bases, so settle at once instead of waiting out the burst.
    if (out.rows === null) flush()
    return { rebased: out.rebased, noChange: out.noChange, ineligible: out.ineligible.length, needsReview: out.needsReview.length, rows: out.rows }
  }, [run, flush])

  /**
   * Takes the result of a write made elsewhere (the import dialog's `importProposalRows(..., { revalidate: false })`):
   * paints its read-back rows (h22), then owes the ONE batched revalidation (h21). Without read-back rows the local
   * rows would be stale, so it settles at once, as `rebase` does. Ignored when another proposal is selected by now.
   */
  const adoptRows = useCallback(
    (proposalId: string, next: readonly ProposalRow[] | null) => {
      if (proposalIdRef.current !== proposalId) return
      setError(null)
      if (next) {
        setRows([...next])
        schedule()
      } else {
        pending.current = true
        flush()
      }
    },
    [schedule, flush],
  )

  const clearError = useCallback(() => setError(null), [])

  return { rows, busy, error, clearError, isCurrent, setRow, revert, rebase, adoptRows }
}
