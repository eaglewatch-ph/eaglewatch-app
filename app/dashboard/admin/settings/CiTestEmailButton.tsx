'use client'

import { useTransition } from 'react'
import { toast } from 'sonner'
import { sendCiSettingsTestEmail } from '@/app/dashboard/reports/securityassistant/critical-incident/actions'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/** "Send test" for the Critical Incident email: runs the real recipient fold
 *  on the latest incident but delivers only to you, with the would-be To/CC/BCC
 *  listed in the email + toast. Bypasses the email pause switch. */
export default function CiTestEmailButton({ disabled }: { disabled?: boolean }) {
  const [pending, start] = useTransition()

  function onSend() {
    start(async () => {
      const res = await sendCiSettingsTestEmail()
      if (res.error) {
        toast.error(res.error)
      } else if (!res.wouldTo?.length) {
        // Match the email body's "(nobody — empty To!)" alarm level.
        toast.warning(
          `Test copy sent to ${res.sentTo}, but a REAL send would reach nobody (empty To) — check the recipient settings.`,
        )
      } else {
        const cc = res.wouldCc?.length ? `, CC: ${res.wouldCc.length}` : ''
        const bcc = res.wouldBcc?.length ? `, BCC: ${res.wouldBcc.length}` : ''
        toast.success(
          `Test copy sent to ${res.sentTo} (based on ${res.incidentLabel}). A real send would reach To: ${res.wouldTo.length}${cc}${bcc}.`,
        )
      }
    })
  }

  return (
    <div className="mt-3 flex items-center gap-3">
      <button
        type="button" onClick={onSend} disabled={disabled || pending}
        className={cn(TAP_MD, 'rounded border border-gray-300 text-gray-700 text-sm px-3 py-1.5 hover:bg-gray-50 disabled:opacity-50')}
      >
        {pending ? 'Sending…' : 'Send me a test incident email'}
      </button>
      <span className="text-xs text-gray-400">
        Uses the most recent incident + the real recipient rules, but only emails you. Bypasses the email pause switch.
      </span>
    </div>
  )
}
