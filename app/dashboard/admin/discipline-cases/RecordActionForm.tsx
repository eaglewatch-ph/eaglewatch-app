'use client'

import { useState, useTransition } from 'react'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { recordActionTaken } from './actions'
import { ACTION_VALUES } from './lib/validate-action'
import { ACTION_LABELS } from './CaseBadges'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const SUSPENSION_KINDS = new Set(['suspension', 'defer_suspension', 'stagger_suspension'])

export function RecordActionForm({ iasId }: { iasId: string }) {
  const safeRefresh = useSafeRefresh()
  const [action, setAction] = useState('')
  const [days, setDays] = useState('')
  const [rtb, setRtb] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [pending, start] = useTransition()
  const needsDays = SUSPENSION_KINDS.has(action)

  function submit() {
    setError(null)
    start(async () => {
      const res = await recordActionTaken({
        iasId, actionTaken: action,
        suspensionDays: needsDays ? Number(days) || null : null,
        rtbDate: needsDays && rtb ? rtb : null,
      })
      // The action revalidates nothing: the ok path refreshes; a returned error only when an earlier rejected call owes one.
      const refreshOwed = noteServerReached()
      if (!res.ok) { setError(res.error); if (refreshOwed) await safeRefresh({ startTransition: start }) }
      else await safeRefresh({ startTransition: start })
    })
  }

  return (
    <div className="rounded-lg border border-rose-300 border-dashed bg-rose-50 p-3 space-y-2">
      <p className="text-xs text-rose-700 font-medium">No action recorded — this case counts as stalled on the admin dashboard.</p>
      <select value={action} onChange={(e) => setAction(e.target.value)} className={cn(TAP_SELECT_MD, 'w-full rounded-md border px-2 py-1.5 text-base md:text-sm')}>
        <option value="">Select action…</option>
        {ACTION_VALUES.map((v) => <option key={v} value={v}>{ACTION_LABELS[v]}</option>)}
      </select>
      {needsDays && (
        <div className="flex gap-2">
          <input type="number" min={1} value={days} onChange={(e) => setDays(e.target.value)} placeholder="Days" className={cn(TAP_MD, 'w-24 rounded-md border px-2 py-1.5 text-base md:text-sm')} />
          <input type="date" value={rtb} onChange={(e) => setRtb(e.target.value)} className={cn(TAP_MD, 'flex-1 rounded-md border px-2 py-1.5 text-base md:text-sm')} aria-label="Return to duty date" />
        </div>
      )}
      {error && <p className="text-xs text-rose-600">{error}</p>}
      <button onClick={submit} disabled={pending || !action} className={cn(TAP_MD, 'w-full rounded-md bg-rose-600 text-white text-sm py-1.5 disabled:opacity-50')}>
        {pending ? 'Recording…' : 'Record action taken'}
      </button>
    </div>
  )
}
