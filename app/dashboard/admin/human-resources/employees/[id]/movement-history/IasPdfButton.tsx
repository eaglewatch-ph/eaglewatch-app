'use client'

// Small client island that handles the PDF download button for RBTD rows
// linked to an IAS record. Lives alongside MovementHistoryTab (server
// component) — the onClick + dynamic import can't live in a server component.

import { Download } from 'lucide-react'
import { toast } from 'sonner'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { shareOrDownload } from '@/lib/share-or-download'
import { actionFailureText } from '@/lib/ui/failure-text'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

type Props = { iasRecordId: string }

export default function IasPdfButton({ iasRecordId }: Props) {
  async function handleClick() {
    try {
      const { renderIasPdf } = await import(
        '@/app/dashboard/admin/deployment/guard-movement/actions-ias-pdf'
      )
      const res = await renderIasPdf(iasRecordId)
      if (!res.ok) {
        toast.error(res.error)
        return
      }
      const bytes = Uint8Array.from(atob(res.base64), (c) => c.charCodeAt(0))
      const blob = new Blob([bytes], { type: 'application/pdf' })
      await shareOrDownload({ blob, filename: res.filename, title: res.filename })
    } catch (e) {
      if (isNextRedirect(e)) return
      // Read-only download: nothing was written, so no recovery refresh; fixed text only.
      addBreadcrumbLazy('action.rejected', 'ias-pdf:download')
      toast.error(actionFailureText(e, 'Could not download the PDF. Check your connection and try again.'))
    }
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      className={cn('ml-2 inline-flex items-center gap-1 text-xs text-link hover:underline', TAP_MD)}
      title="Download IAS PDF"
    >
      <Download className="size-3.5 shrink-0" aria-hidden="true" />
      IAS PDF
    </button>
  )
}
