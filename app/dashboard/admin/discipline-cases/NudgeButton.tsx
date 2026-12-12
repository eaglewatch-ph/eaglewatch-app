'use client'

import { useState, useTransition } from 'react'
import { Bell } from 'lucide-react'
import { nudgeDisciplineCase } from './nudge-actions'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/** Per-case "Nudge discipline team" button, shown in the drawer on stalled IAS
 *  cases. Fires the nudge and reports the result inline (including the 12h
 *  cooldown message when re-nudged too soon). */
export function NudgeButton({ iasId }: { iasId: string }) {
  const [msg, setMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null)
  const [pending, start] = useTransition()

  function fire() {
    setMsg(null)
    start(async () => {
      const res = await nudgeDisciplineCase({ iasId })
      setMsg(res.ok
        ? { tone: 'ok', text: `Nudged ${res.recipients} discipline ${res.recipients === 1 ? 'officer' : 'officers'}.` }
        : { tone: 'err', text: res.error })
    })
  }

  return (
    <div className="space-y-1.5">
      <button
        type="button"
        onClick={fire}
        disabled={pending}
        className={cn(TAP_MD, 'w-full inline-flex items-center justify-center gap-1.5 rounded-md border border-amber-300 bg-amber-50 px-3 py-1.5 text-sm font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50')}
      >
        <Bell className="h-3.5 w-3.5" aria-hidden="true" />
        {pending ? 'Nudging…' : 'Nudge discipline team'}
      </button>
      {msg && <p className={`text-xs ${msg.tone === 'ok' ? 'text-emerald-600' : 'text-amber-700'}`}>{msg.text}</p>}
    </div>
  )
}
