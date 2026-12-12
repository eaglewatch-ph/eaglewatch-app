'use client'

import { useTransition } from 'react'
import { toast } from 'sonner'
import { previewDdoAutomation } from '@/app/dashboard/admin/materials/duty-detail-order/actions'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export default function DdoAutomationPreviewButton() {
  const [pending, start] = useTransition()
  return (
    <button
      type="button"
      disabled={pending}
      onClick={() =>
        start(async () => {
          const res = await previewDdoAutomation()
          if (!res.ok) { toast.error(res.error); return }
          const a = res.data
          const parts = [
            a.autogen.willRun
              ? `Would generate ${a.autogen.targeted} of ${a.autogen.nonCurrentBefore} missing${a.autogen.stamped ? '' : ' (continues next run)'}`
              : a.autogen.enabled ? 'Autogen: not scheduled today' : 'Autogen: off',
            a.digest.willFire ? `Digest would fire (${a.digest.nonCurrent} sites)` : `Digest: ${a.digest.reason}`,
            a.reminder.willFire ? `Reminder would fire (${a.reminder.nonCurrent} sites)` : `Reminder: ${a.reminder.reason}`,
            a.cadence.masterOn
              ? `Auto-email: ${a.cadence.targeted} due today${a.cadence.candidates > a.cadence.targeted ? ` (capped from ${a.cadence.candidates})` : ''}`
              : 'Auto-email: off',
          ]
          toast.message(parts.join(' · '), { duration: 12000 })
        })
      }
      className={cn('text-xs text-blue-700 hover:underline disabled:opacity-50', TAP_MD)}
    >
      {pending ? 'Checking…' : 'Preview automation (dry run)'}
    </button>
  )
}
