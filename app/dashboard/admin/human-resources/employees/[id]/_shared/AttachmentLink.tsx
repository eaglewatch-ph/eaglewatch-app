// app/dashboard/admin/human-resources/employees/[id]/_shared/AttachmentLink.tsx
//
// Click handler that asks the server action for a 1-hour signed URL and opens
// it in a new tab. Avoids inlining signed URLs in HTML.
//
// The single copy: discipline-information/ carried a byte-identical duplicate
// pointing at a duplicate minter.

'use client'

import { useState } from 'react'
import { toast } from 'sonner'
import { getHrDocumentSignedUrl } from './hr-documents'
import type { HrAttachmentArea } from '@/lib/employee-profile/hr-attachments'
import { cn } from '@/lib/utils'
import { openPendingTab } from '@/lib/ui/new-tab-fallback'
import { TAP_MD } from '@/lib/ui/tap-target'

export default function AttachmentLink({
  area, employeeId, path, children, ariaLabel = 'Open attachment',
}: {
  /** Which sub-tree of the `hr-documents` bucket owns this file. */
  area: HrAttachmentArea
  /** The employee the file must belong to — asserted server-side. */
  employeeId: string
  path: string
  children: React.ReactNode
  ariaLabel?: string
}) {
  const [busy, setBusy] = useState(false)
  return (
    <button
      type="button"
      disabled={busy}
      aria-busy={busy}
      aria-label={ariaLabel}
      onClick={async () => {
        setBusy(true)
        const tab = openPendingTab() // inside the click, before the signing call (a late window.open is dropped by the pop-up blocker)
        try {
          const res = await getHrDocumentSignedUrl(area, employeeId, path)
          if (res.ok) tab.show(res.url, 'Could not open the attachment. Try again.', 'file')
          else toast.error(res.error)
        } finally {
          tab.cancel()
          setBusy(false)
        }
      }}
      className={cn(TAP_MD, 'inline-flex items-center gap-1 text-xs text-blue-600 hover:underline disabled:opacity-50')}
    >
      {children}
    </button>
  )
}
