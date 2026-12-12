'use client'

import { useTransition } from 'react'
import { toast } from 'sonner'
import { sendDisciplineNudgeTestEmail } from './actions'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/** "Send me a test nudge email" — delivers a sample stalled-case digest to the
 *  current admin's own address. Diagnostic: bypasses the global email pause. */
export default function DisciplineNudgeTestButton({ disabled }: { disabled?: boolean }) {
  const [pending, start] = useTransition()

  function onSend() {
    start(async () => {
      const res = await sendDisciplineNudgeTestEmail()
      if (res.error) toast.error(res.error)
      else toast.success(`Test nudge digest sent to ${res.sentTo}. Check your inbox.`)
    })
  }

  return (
    <div className="flex items-center gap-3">
      <button
        type="button" onClick={onSend} disabled={disabled || pending}
        className={cn(TAP_MD, 'rounded border border-gray-300 text-gray-700 text-sm px-3 py-1.5 hover:bg-gray-50 disabled:opacity-50')}
      >
        {pending ? 'Sending…' : 'Send me a test nudge email'}
      </button>
      <span className="text-xs text-gray-400">
        Sends a sample digest to your own email using the real template. Bypasses the email pause switch.
      </span>
    </div>
  )
}
