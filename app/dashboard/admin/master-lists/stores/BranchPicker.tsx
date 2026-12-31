'use client'

import { useState, useTransition, useRef, useEffect } from 'react'
import { reassignStoreGroupBranch } from '@/lib/store-groups/actions'
import { ACTION_FAILED_MESSAGE, rethrowIfRedirect } from '@/components/store-groups/action-failure'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

interface StoreOption {
  id: string
  name: string
  /** Optional hint shown beside the name; callers may omit it. */
  sa_name_raw?: string | null
  /** When given, only active statuses are offered as a replacement (the reassign RPC refuses anything else,
   *  spec clarification 6). Omitted = no status information, so the option is offered. */
  status?: string | null
}

const ACTIVE = new Set<string>(DETACHMENT_ACTIVE_STATUSES)

interface Props {
  detachmentId: string
  branchName: string
  allStores: StoreOption[]
}

export default function BranchPicker({ detachmentId, branchName, allStores }: Props) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  // `pending` tracks OUR write only (not useTransition().isPending), as in MoveToGroupButton /
  // GroupHeaderLabel: setError lands after the action's await, outside the transition, so isPending
  // could still disable the options after the error showed, and a refresh started inside the
  // transition would hold them until the refreshed page painted. The transition stays so a rethrown
  // redirect reaches the error boundary.
  const [pending, setPending] = useState(false)
  const [, startTransition] = useTransition()
  const inFlight = useRef(false)   // synchronous double-click guard (state lags a tick)
  const popRef = useRef<HTMLSpanElement>(null)
  const safeRefresh = useSafeRefresh()
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    const close = () => { setOpen(false); setSearch(''); setError(null) }
    const onDoc = (e: MouseEvent) => {
      if (popRef.current && !popRef.current.contains(e.target as Node)) close()
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey) }
  }, [open])

  const filtered = allStores.filter((s) =>
    s.id !== detachmentId && (s.status == null || ACTIVE.has(s.status)) && s.name.toLowerCase().includes(search.toLowerCase())
  ).slice(0, 20)

  const doSwap = (newId: string) => {
    if (inFlight.current) return
    inFlight.current = true
    setPending(true)
    setError(null)
    startTransition(async () => {
      let reread = false
      try {
        const res = await reassignStoreGroupBranch({ oldId: detachmentId, newId })
        if ('error' in res) { setError(res.error); return }
        setOpen(false); setSearch('')
        reread = true
      } catch (e) {
        // A rejected action (role refusal throws) is a failure, not a hang.
        rethrowIfRedirect(e)
        addBreadcrumbLazy('action.rejected', 'branch-picker:swap')
        setError(actionFailureText(e, ACTION_FAILED_MESSAGE))
        // The swap may have landed with only the response lost: re-read. Not when signed out (that GET would leave the page).
        reread = !isSignedOutRejection(e)
      } finally {
        inFlight.current = false
        setPending(false)
        if (reread) void safeRefresh()   // after the write is released, so it can never hold the options disabled
      }
    })
  }

  return (
    <span ref={popRef} className="relative">
      <button type="button"
        onClick={(e) => { e.stopPropagation(); setOpen((o) => !o) }}
        title="Change store"
        aria-expanded={open}
        aria-haspopup="dialog"
        className={cn(TAP_MD, 'text-xs font-medium px-2 py-0.5 rounded border border-gray-300 bg-gray-50 text-gray-600 hover:bg-blue-50 hover:border-blue-400 hover:text-blue-700')}>
        Change
      </button>

      {open && (
        <div role="dialog" aria-label="Change store" onClick={(e) => e.stopPropagation()}
          className="absolute z-30 left-0 top-full mt-1 w-72 bg-white rounded-lg shadow-xl border border-gray-200 p-2 text-left">
          <div className="text-xs font-semibold text-gray-700 mb-2 px-1">
            Replace &quot;{branchName}&quot; with:
          </div>
          <input
            autoFocus value={search} onChange={(e) => setSearch(e.target.value)}
            placeholder="Search stores…"
            className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1.5 text-base md:text-sm mb-2')}
          />
          <div className="max-h-48 overflow-y-auto">
            {filtered.map((s) => (
              <button key={s.id} type="button" disabled={pending}
                onClick={() => doSwap(s.id)}
                className={cn(TAP_MD, 'w-full text-left px-2 py-1.5 text-sm hover:bg-blue-50 rounded flex justify-between items-center disabled:opacity-60')}>
                <span className="font-medium text-gray-900">{s.name}</span>
                {s.sa_name_raw && (
                  <span className="text-xs text-gray-400 ml-2">{s.sa_name_raw}</span>
                )}
              </button>
            ))}
            {filtered.length === 0 && (
              <div className="text-xs text-gray-400 text-center py-3">No matching stores</div>
            )}
          </div>
          {error ? <p role="alert" className="px-2 pb-2 pt-1 text-xs text-red-600">{error}</p> : null}
        </div>
      )}
    </span>
  )
}
