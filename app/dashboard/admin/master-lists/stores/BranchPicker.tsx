'use client'

import { useState, useTransition, useRef } from 'react'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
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
  const safeRefresh = useSafeRefresh()
  const [error, setError] = useState<string | null>(null)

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
    <Popover open={open} onOpenChange={(next) => { setOpen(next); if (!next) { setSearch(''); setError(null) } }}>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" size="xs" title="Change store" onClick={(e) => e.stopPropagation()} className={TAP_MD}>
          Change
        </Button>
      </PopoverTrigger>

      {/* A portal, so the table cannot cut it or paint over it. */}
      <PopoverContent align="start" collisionPadding={8} aria-label="Change store" onClick={(e) => e.stopPropagation()}
        className="max-h-(--radix-popover-content-available-height) overflow-y-auto rounded-xl p-2 text-left">
        <div className="mb-2 break-words px-1 text-sm font-semibold">
          Replace &quot;{branchName}&quot; with:
        </div>
        <Input
          value={search} onChange={(e) => setSearch(e.target.value)}
          placeholder="Search stores…"
          className={cn(TAP_MD, 'mb-2')}
        />
        <div className="max-h-48 overflow-y-auto">
          {filtered.map((s) => (
            <button key={s.id} type="button" disabled={pending}
              onClick={() => doSwap(s.id)}
              className={cn(TAP_MD, 'flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-sm outline-none hover:bg-muted focus-visible:ring-[3px] focus-visible:ring-inset focus-visible:ring-ring/50 disabled:opacity-60')}>
              <span className="min-w-0 break-words font-medium text-foreground">{s.name}</span>
              {s.sa_name_raw && (
                <span className="ml-2 text-xs text-muted-foreground">{s.sa_name_raw}</span>
              )}
            </button>
          ))}
          {filtered.length === 0 && (
            <div className="py-3 text-center text-xs text-muted-foreground">No matching stores</div>
          )}
        </div>
        {error ? <p role="alert" className="px-2 pb-2 pt-1 text-xs text-danger-fg">{error}</p> : null}
      </PopoverContent>
    </Popover>
  )
}
