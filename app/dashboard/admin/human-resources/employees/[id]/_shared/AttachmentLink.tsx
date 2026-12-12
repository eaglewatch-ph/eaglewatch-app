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
        const res = await getHrDocumentSignedUrl(area, employeeId, path)
        setBusy(false)
        if (res.ok) window.open(res.url, '_blank', 'noopener,noreferrer')
        else toast.error(res.error)
      }}
      className={cn(TAP_MD, 'inline-flex items-center gap-1 text-xs text-blue-600 hover:underline disabled:opacity-50')}
    >
      {children}
    </button>
  )
}
