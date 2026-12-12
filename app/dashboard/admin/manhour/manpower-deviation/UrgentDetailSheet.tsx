// app/dashboard/admin/manhour/manpower-deviation/UrgentDetailSheet.tsx
//
// Slide-in detail panel for an urgent-list row. Reuses the same per-stream
// ExpandedPanel components rendered inline on the dedicated stream pages —
// so the review controls (Approve/Deny via ApproveDenyButtons, audit
// override, ReadOnlyReviewBlock for past decisions) look identical here.
//
// Best shadcn fit: Sheet (right-anchored slide-in on desktop, bottom on
// mobile via the side prop). Dialog would feel too modal for browsing a
// list; Popover too small for the metadata + actions.
//
// Lazy-fetches the full row via getExtensionRow / getUndertimeRow /
// getUnmannedRow on open, so the urgent list payload stays small even
// when N is high.

'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Button } from '@/components/ui/button'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { Skeleton } from '@/components/ui/skeleton'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { CircleAlert, Info } from 'lucide-react'
import ExtensionExpandedPanel from './ExtensionExpandedPanel'
import UndertimeExpandedPanel from './UndertimeExpandedPanel'
import UnmannedExpandedPanel from './UnmannedExpandedPanel'
import {
  getExtensionRow,
  getUndertimeRow,
  getUnmannedRow,
} from './duty-gaps-actions'
import type { ExtensionRow } from './extension-config'
import type { UndertimeRow } from './undertime-config'
import type { UnmannedRow } from './unmanned-config'
import type { UrgentRow } from './_shared/dashboard-data'
import { DetailRefetchContext, type DetailRefetchReason } from './_shared/detail-refetch'
import { actionFailureText } from '@/lib/ui/failure-text'

type Props = {
  /** Row to fetch + display. null = sheet closed (use the open prop too). */
  row: UrgentRow | null
  open: boolean
  onOpenChange: (open: boolean) => void
  isAdmin: boolean
  /** Manhour-section edit right (classification axis). Forwarded straight into
   *  whichever ExpandedPanel this sheet renders, so the sheet and the inline
   *  expansion offer the same controls. Defaults false — fails closed. */
  canEdit?: boolean
}

type LoadedState =
  | { kind: 'extension'; data: ExtensionRow }
  | { kind: 'undertime'; data: UndertimeRow }
  | { kind: 'unmanned';  data: UnmannedRow }

type DetailState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | LoadedState
  | { kind: 'error';     message: string; retryStale?: true }

const STREAM_TITLE: Record<UrgentRow['stream'], string> = {
  extensions: 'Extension',
  undertime:  'Undertime',
  unmanned:   'Unmanned post',
}

// Fixed text for a REJECTED load (network drop, deploy): never the caught value's text (house rule S).
const LOAD_FAILED = "Couldn't load this item. Close and try again."
const STALE_NOTICE = 'Someone else already reviewed this item. Its current status is shown below.'
// A 'stale' re-read that failed: the row on screen is the old pending copy, so say so and offer no review controls (the error state renders no panel).
// The list behind the sheet drops the decided row, so there may be nothing to reopen: the error state offers a Retry instead.
const STALE_LOAD_FAILED = "Someone else already reviewed this item, but its current status couldn't be loaded."

/** Read the row for its stream. Resolves to the loaded row, or an error state when the action RETURNED an error; rejects like the action. */
function fetchDetail(row: UrgentRow): Promise<LoadedState | { kind: 'error'; message: string }> {
  if (row.stream === 'extensions') {
    return getExtensionRow(row.id).then((r) =>
      r.row ? ({ kind: 'extension' as const, data: r.row }) : ({ kind: 'error' as const, message: r.error ?? 'Failed to load' }))
  }
  if (row.stream === 'undertime') {
    return getUndertimeRow(row.id).then((r) =>
      r.row ? ({ kind: 'undertime' as const, data: r.row }) : ({ kind: 'error' as const, message: r.error ?? 'Failed to load' }))
  }
  return getUnmannedRow(row.id).then((r) =>
    r.row ? ({ kind: 'unmanned' as const, data: r.row }) : ({ kind: 'error' as const, message: r.error ?? 'Failed to load' }))
}

export default function UrgentDetailSheet({ row, open, onOpenChange, isAdmin, canEdit = false }: Props) {
  const safeRefresh = useSafeRefresh()
  const [state, setState] = useState<DetailState>({ kind: 'idle' })
  // True after a review control reported "someone else already reviewed this"; cleared when the row changes or the sheet closes.
  const [staleNotice, setStaleNotice] = useState(false)
  // True while the could-not-load state's Retry re-read is in flight (Retry shows busy and is disabled).
  const [retrying, setRetrying] = useState(false)
  // The row the sheet is currently showing (null when closed) and a re-read counter: a re-read result lands only if the sheet still shows
  // the row it was started for and no newer re-read has started.
  const activeRow = useRef<UrgentRow | null>(null)
  const refetchSeq = useRef(0)

  useEffect(() => {
    if (!open || !row) {
      // Reset when closing so the next open starts fresh, not flashing the
      // previous row's data while the new fetch is in flight.
      setState({ kind: 'idle' })
      setStaleNotice(false)
      setRetrying(false)
      return
    }
    let cancelled = false
    activeRow.current = row
    setState({ kind: 'loading' })
    setStaleNotice(false)
    setRetrying(false)

    fetchDetail(row).then(
      (next) => { if (!cancelled) setState(next) },
      (e: unknown) => {
        if (cancelled || isNextRedirect(e)) return
        // A rejected action (network drop, deploy) would otherwise leave the skeleton up forever. Fixed text, never the caught value's.
        addBreadcrumbLazy('action.rejected', 'manpower-deviation:detail-load')
        setState({ kind: 'error', message: actionFailureText(e, LOAD_FAILED) })
      },
    )
    return () => {
      cancelled = true
      activeRow.current = null
      refetchSeq.current += 1
    }
  }, [open, row])

  // Re-read the row WITHOUT going back to the skeleton: the current data stays on screen while it loads. Called by the review controls after a
  // decision lands ('decided') or the server said someone else already decided the row ('stale'): the row lives in client state here, so a
  // router refresh alone never updates it. A failed 'decided' re-read keeps the data (the controls are already settled); a failed 'stale'
  // re-read must not leave the old pending copy with live controls under a "current status" notice, so it ends in a fixed error state.
  // A call for a row the sheet no longer shows (a late answer for an item whose sheet was closed or switched) does nothing at all.
  // Returns whether the sheet took the call: false for a late one, so the caller can show the message another way.
  // `noticeOnSuccess` (the could-not-load state's Retry): the notice is raised only once the re-read succeeds, not while it is in flight.
  const reread = useCallback((reason: DetailRefetchReason, noticeOnSuccess: boolean): boolean => {
    if (!open || !row || activeRow.current !== row) return false
    if (reason === 'stale' && !noticeOnSuccess) setStaleNotice(true)
    const seq = ++refetchSeq.current
    const failStale = () => {
      if (reason !== 'stale') return
      setStaleNotice(false)
      setRetrying(false)
      setState({ kind: 'error', message: STALE_LOAD_FAILED, retryStale: true })
    }
    fetchDetail(row).then(
      (next) => {
        if (activeRow.current !== row || refetchSeq.current !== seq) return
        if (next.kind !== 'error') {
          setState(next)
          setRetrying(false)
          if (noticeOnSuccess) setStaleNotice(true)
        } else failStale()
      },
      (e: unknown) => {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'manpower-deviation:detail-refetch')
        if (activeRow.current !== row || refetchSeq.current !== seq) return
        failStale()
      },
    )
    return true
  }, [open, row])
  const refetch = useCallback((reason: DetailRefetchReason): boolean => reread(reason, false), [reread])
  const retry = () => {
    setRetrying(true)
    if (!reread('stale', true)) setRetrying(false)
  }

  // The panel's review controls refresh the page themselves (probed safe refresh) and call `refetch` above for the sheet's own copy of the
  // row; the review actions revalidate nothing. Returning to the tab also repaints the lists behind the sheet.
  useEffect(() => {
    if (!open) return
    const onVisibility = () => { if (!document.hidden) void safeRefresh({ silent: true }) }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [open, safeRefresh])

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full sm:max-w-lg overflow-y-auto">
        <SheetHeader>
          <SheetTitle>
            {row ? `${STREAM_TITLE[row.stream]} detail` : 'Deviation detail'}
          </SheetTitle>
          {row && (
            <SheetDescription>
              {row.label} · <span className="text-destructive">{row.daysPending}d pending</span>
            </SheetDescription>
          )}
        </SheetHeader>

        <DetailRefetchContext.Provider value={refetch}>
          <div className="px-4 pb-6">
            {staleNotice && (
              <Alert className="mb-3 py-2">
                <Info />
                <AlertDescription>{STALE_NOTICE}</AlertDescription>
              </Alert>
            )}

            {state.kind === 'loading' && (
              <div className="space-y-3" aria-busy="true">
                <Skeleton className="h-4 w-full" />
                <Skeleton className="h-4 w-3/4" />
                <Skeleton className="h-4 w-2/3" />
                <Skeleton className="h-24 w-full" />
              </div>
            )}

            {state.kind === 'error' && (
              <Alert variant="destructive">
                <CircleAlert />
                <AlertDescription>
                  <p>{state.message}</p>
                  {state.retryStale && (
                    <Button type="button" variant="outline" size="sm" className={`mt-1 ${TAP_ALWAYS}`} disabled={retrying} aria-busy={retrying} onClick={retry}>
                      {retrying ? 'Retrying…' : 'Retry'}
                    </Button>
                  )}
                </AlertDescription>
              </Alert>
            )}

            {state.kind === 'extension' && <ExtensionExpandedPanel row={state.data} isAdmin={isAdmin} canEdit={canEdit} />}
            {state.kind === 'undertime' && <UndertimeExpandedPanel row={state.data} isAdmin={isAdmin} canEdit={canEdit} />}
            {state.kind === 'unmanned'  && <UnmannedExpandedPanel  row={state.data} isAdmin={isAdmin} canEdit={canEdit} />}
          </div>
        </DetailRefetchContext.Provider>
      </SheetContent>
    </Sheet>
  )
}
