'use client'

// Bulk soft-delete layer for the Sound-off History list (admin / SA view only).
// Mirrors the SA report tables' pattern (useRowSelection + BulkBar + the shared
// reports-trash soft-delete action). The selectable unit here is a *duty session*
// (a Start+End pair, an open Start, an orphan End, or a Day-off) — selecting one
// soft-deletes all of its underlying guard_soundoffs rows, so both legs of a pair
// go to Trash together. Permission is enforced server-side by softDeleteOwned
// (admin-or-owner); checkboxes only render on rows the viewer may delete.

import { createContext, useContext, useMemo, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { useRowSelection } from '@/components/admin/bulk/useRowSelection'
import BulkBar from '@/components/admin/bulk/BulkBar'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { softDeleteGuardSoundoffs } from '@/app/dashboard/admin/reports-trash/actions'
import { TAP_ICON_MD } from '@/lib/ui/tap-target'

type BulkCtx = {
  enabled: boolean
  isSelected: (key: string) => boolean
  toggle: (key: string, opts?: { shift?: boolean }) => void
  allSelected: boolean
  someSelected: boolean
  toggleAll: () => void
}

const Ctx = createContext<BulkCtx | null>(null)
export function useGuardSoundoffBulk(): BulkCtx | null {
  return useContext(Ctx)
}

// Header select-all checkbox. Dropped into the "#" <th> so we don't disturb the
// banded table's colSpan/rowSpan header math.
export function BulkHeaderCheckbox() {
  const bulk = useGuardSoundoffBulk()
  if (!bulk?.enabled) return null
  return (
    // tap-ok: only rendered inside page.tsx's `hidden md:block` desktop table
    // header (the `#` <th>) — the `md:hidden` card list has no header row and
    // never mounts this checkbox, so it never reaches a thumb.
    <input
      type="checkbox"
      aria-label="Select all sound-offs on this page"
      className="mr-1 align-middle accent-red-600"
      checked={bulk.allSelected}
      ref={(el) => { if (el) el.indeterminate = bulk.someSelected && !bulk.allSelected }}
      onChange={bulk.toggleAll}
    />
  )
}

// Per-row checkbox used inside SessionRow / SessionCard. Renders nothing when the
// viewer can't delete the row or bulk mode is off.
//
// Rendered in three call sites: two inside SessionRow's `hidden md:block` desktop
// table cells (dense `<td>`, must not grow, never reaches a thumb) and one inside
// SessionCard's `md:hidden` mobile footer (has room, and IS thumb-reachable). Same
// component in both, so it can't opt out — CheckRow-style label-as-target sized
// with TAP_ICON_MD: 44x44 below `md` (the mobile card), reverts to its native small
// footprint at `md`+ (the desktop table), matching the page's own `md` switch.
export function SessionSelectCheckbox({ sessionKey, canEdit }: { sessionKey: string; canEdit: boolean }) {
  const bulk = useGuardSoundoffBulk()
  if (!bulk?.enabled || !canEdit) return null
  const checked = bulk.isSelected(sessionKey)
  return (
    <label
      className={`mr-2 inline-flex items-center justify-center align-middle cursor-pointer ${TAP_ICON_MD}`}
    >
      <input
        type="checkbox"
        aria-label="Select sound-off"
        className="sr-only"
        checked={checked}
        onClick={(e) => bulk.toggle(sessionKey, { shift: (e as React.MouseEvent).shiftKey })}
        onChange={() => { /* controlled; toggle handled in onClick to capture shift */ }}
      />
      <span
        className={`h-4 w-4 flex-shrink-0 rounded border flex items-center justify-center transition-colors ${
          checked ? 'bg-red-600 border-red-600' : 'border-gray-300 bg-white'
        }`}
      >
        {checked && (
          <svg className="h-2.5 w-2.5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={4}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
          </svg>
        )}
      </span>
    </label>
  )
}

// Why rows of a bulk Trash were skipped, from the action's per-reason counts (zero parts omitted). An answer without the
// breakdown keeps the one reason it always had.
const SKIP_LABELS: Array<[string, string]> = [
  ['locked', 'period closed'], ['otherSite', 'other site'], ['notServed', 'store closed that day'],
  ['unknown', 'could not check'], ['busy', 'busy, try again'], ['gone', 'already in Trash'], ['noRight', 'no permission'],
  ['reportPending', 'a pending report must be decided first'],
]
function skipReasons(by: Record<string, number> | undefined): string {
  const parts = SKIP_LABELS.filter(([k]) => (by?.[k] ?? 0) > 0)
  // No breakdown, or only the permission reason: the one reason it always had.
  if (parts.length === 0 || (parts.length === 1 && parts[0][0] === 'noRight')) return 'no permission'
  return parts.map(([k, label]) => `${label}: ${by![k]}`).join(', ')
}

export default function GuardSoundoffBulkProvider({
  enabled,
  orderedKeys,
  idsByKey,
  children,
}: {
  enabled: boolean
  orderedKeys: string[]
  idsByKey: Record<string, string[]>
  children: React.ReactNode
}) {
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const sel = useRowSelection(orderedKeys)
  const [busy, startBusy] = useTransition()
  // Bulk-delete dialog: the selection is captured at click time (the counts in the
  // title are the array sent to the action) and kept in its own state, with `open`
  // driven separately so the copy does not blank during the close animation.
  const [bulk, setBulk] = useState<{ sessions: number; ids: string[] }>({ sessions: 0, ids: [] })
  const [bulkOpen, setBulkOpen] = useState(false)

  const value = useMemo<BulkCtx>(() => ({
    enabled,
    isSelected: sel.isSelected,
    toggle: sel.toggle,
    allSelected: sel.allOnPageSelected,
    someSelected: sel.someOnPageSelected,
    toggleAll: () => (sel.allOnPageSelected ? sel.clear() : sel.setAll(orderedKeys)),
  }), [enabled, sel, orderedKeys])

  function handleDelete() {
    const keys = Array.from(sel.selected)
    const ids = keys.flatMap((k) => idsByKey[k] ?? [])
    if (ids.length === 0) return
    setBulk({ sessions: keys.length, ids })
    setBulkOpen(true)
  }

  function runDelete() {
    const ids = bulk.ids
    startBusy(async () => {
      try {
        const res = await softDeleteGuardSoundoffs(ids)
        // The action returned (ok or a returned error): the server answered, so a connection-lost toast / armed retry is stale (h34).
        const owed = noteServerReached()
        if (!res.ok) {
          toast.error(res.error)
          if (owed) void safeRefresh() // a returned error revalidated nothing: run the owed recovery refresh
          return
        }
        sel.clear()
        const extra = (res.skipped ? ` (${res.skipped} skipped — ${skipReasons(res.skippedBy)})` : '')
          + (res.notProcessed ? `. ${res.notProcessed} not processed — run Trash again on them` : '')
        if (res.count === 0) {
          // Nothing was trashed (every row was someone else's, or already gone).
          // softDeleteOwned returns early without revalidating here, so refresh to
          // drop any rows that were already gone.
          toast.info(`Nothing moved to Trash${extra}`)
          void safeRefresh()
          return
        }
        // softDeleteOwned revalidates /dashboard/reports/guard/soundoff (this page),
        // so the success path needs no router.refresh() (the rejection path below does).
        toast.success(`${res.count} sound-off${res.count === 1 ? '' : 's'} moved to Trash${extra}.`, {
          action: {
            label: 'View Trash',
            onClick: () => router.push('/dashboard/admin/reports-trash?tab=guard_soundoff'),
          },
        })
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'guard-soundoff:bulk-delete')
        // The call rejected, so some or all rows may already be in Trash: refresh once so the list shows the truth.
        toast.error(actionFailureText(e, maybeDoneText('Delete', 'in Trash')))
        if (!isSignedOutRejection(e)) void safeRefresh()
      } finally {
        setBulkOpen(false)
      }
    })
  }

  return (
    <Ctx.Provider value={value}>
      {children}
      {enabled && sel.count > 0 && (
        <BulkBar
          count={sel.count}
          onClear={sel.clear}
          selectAll={sel.allOnPageSelected ? null : { label: 'Select all on page', onClick: () => sel.setAll(orderedKeys) }}
          actions={[{ key: 'delete', label: busy ? 'Deleting…' : 'Delete', tone: 'danger', onClick: handleDelete, disabled: busy }]}
        />
      )}
      <ConfirmActionDialog
        open={bulkOpen}
        onOpenChange={setBulkOpen}
        title={`Delete ${bulk.sessions} session${bulk.sessions > 1 ? 's' : ''} (${bulk.ids.length} sound-off${bulk.ids.length > 1 ? 's' : ''})?`}
        description="They move to Trash — a super-admin can restore them."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={busy}
        onConfirm={runDelete}
      />
    </Ctx.Provider>
  )
}
