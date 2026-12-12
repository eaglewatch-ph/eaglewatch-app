'use client'

// Small client island that handles the PDF download button for RBTD rows
// linked to an IAS record. Lives alongside MovementHistoryTab (server
// component) — the onClick + dynamic import can't live in a server component.

import { shareOrDownload } from '@/lib/share-or-download'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

type Props = { iasRecordId: string }

export default function IasPdfButton({ iasRecordId }: Props) {
  async function handleClick() {
    const { renderIasPdf } = await import(
      '@/app/dashboard/admin/deployment/guard-movement/actions-ias-pdf'
    )
    const res = await renderIasPdf(iasRecordId)
    if (!res.ok) {
      alert(res.error)
      return
    }
    const bytes = Uint8Array.from(atob(res.base64), (c) => c.charCodeAt(0))
    const blob = new Blob([bytes], { type: 'application/pdf' })
    await shareOrDownload({ blob, filename: res.filename, title: res.filename })
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      className={cn('ml-2 inline-flex items-center text-xs text-blue-600 hover:underline', TAP_MD)}
      title="Download IAS PDF"
    >
      &#11015; IAS PDF
    </button>
  )
}
