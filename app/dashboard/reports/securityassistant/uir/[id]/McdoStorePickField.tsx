'use client'

// "McDo store (roving post)": which McDo store a report on a roving post is about. Sits on the UIR page for any review status, so an SA or admin
// can set or fix it (also after approval, until the report is sent). `stored` is the RAW value the page read (the pick action compares it); a
// pick whose store has left the post's list shows as "Not picked" but is still re-pickable.
import { useState, useTransition } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { failedText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import type { SendState } from '@/lib/mcdo-form/types'
import { setUirMcdoStore } from '../mcdo/actions'

const RECONCILE_HREF = '/dashboard/reports/securityassistant/mcdonalds/stores/reconcile'

// What a locked report's send state means for the reviewer (only `sent` is a delivery).
const LOCKED_TEXT: Partial<Record<SendState, string>> = {
  sent: 'Already sent to McDo',
  sending: 'Being sent to McDo',
  uncertain: 'Send to McDo not confirmed yet',
  skipped_duplicate: 'Not sent: McDo already has this report',
}

export default function McdoStorePickField({ uirId, options, picked, stored, canEdit, locked, lockedStoreName: delistedName, sendState, isAdmin }: {
  uirId: string
  options: Array<{ id: string; code: string; name: string }>
  /** The effective pick (null when none, or when its store left the list). */
  picked: string | null
  /** The raw stored value, sent back as the compare-and-set `expected`. */
  stored: string | null
  canEdit: boolean
  /** The report is already sent (or being sent) to McDo: shown read-only. */
  locked: boolean
  /** The destination's name when a locked report's store is no longer on the post's list (the page reads that one store). */
  lockedStoreName?: string | null
  /** The send row's state, for the read-only wording. */
  sendState: SendState | null
  isAdmin: boolean
}) {
  const safeRefresh = useSafeRefresh()
  const [value, setValue] = useState(picked ?? '')
  const [busy, startTransition] = useTransition()
  // Locked reports keep their stored store even after it left the post's list: name it when the list still has it, never as "Not picked".
  const lockedStore = options.find((x) => x.id === stored)
  const lockedStoreName = lockedStore ? [lockedStore.code, lockedStore.name].filter(Boolean).join(' · ') : (delistedName ?? null)

  const save = () => {
    startTransition(async () => {
      try {
        const r = await setUirMcdoStore(uirId, stored, value || null)
        const owed = noteServerReached()
        if ('error' in r) {
          if (owed) void safeRefresh()
          toast.error(r.error)
          return
        }
        toast.success('Store saved.')
        void safeRefresh()
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'uir-mcdo-store')
        toast.error(actionFailureText(e, failedText('Saving')))
        if (!isSignedOutRejection(e)) void safeRefresh()
      }
    })
  }

  return (
    <div className="space-y-1 rounded-lg border border-gray-200 bg-white p-3" data-testid="mcdo-store-pick">
      <p className="text-xs font-semibold text-gray-700">McDo store (roving post)</p>
      {locked ? (
        <p className="text-sm text-gray-700">{(sendState && LOCKED_TEXT[sendState]) ?? 'Already with McDo'}{lockedStoreName ? `: ${lockedStoreName}` : ''}. The store can’t be changed here.</p>
      ) : options.length === 0 ? (
        <p className="text-xs text-gray-600">
          No stores on this post’s list yet — an admin adds them on{' '}
          {isAdmin ? <Link className="text-blue-700 underline" href={RECONCILE_HREF}>Reconcile</Link> : 'Reconcile'}.
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="McDo store"
            className={`min-w-0 max-w-xs flex-1 rounded border border-gray-300 bg-white px-2 py-1 text-sm ${TAP_ALWAYS}`}
            disabled={!canEdit || busy}
            value={value}
            onChange={(e) => setValue(e.target.value)}
          >
            <option value="">Not picked</option>
            {options.map((o) => <option key={o.id} value={o.id}>{[o.code, o.name].filter(Boolean).join(' · ')}</option>)}
          </select>
          <Button type="button" size="sm" disabled={!canEdit || busy || value === (picked ?? '')} onClick={save}>Save store</Button>
        </div>
      )}
    </div>
  )
}
