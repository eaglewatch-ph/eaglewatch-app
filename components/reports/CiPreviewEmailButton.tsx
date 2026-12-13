'use client'

// components/reports/CiPreviewEmailButton.tsx
//
// Always-visible "Preview email" for ONE incident (admins only: the caller decides who sees it). Opens the shared CiEmailPreviewDialog
// with the SAVED recipient list the page already loaded, so the preview shows what a send would use today, whatever the status is
// (the status form's own button only appears once "Email sent" is picked). Read-only: nothing is sent or written.

import { useCallback, useState } from 'react'
import CiEmailPreviewDialog from '@/components/reports/CiEmailPreviewDialog'
import type { RecipientPrefs } from '@/lib/reports/incident-recipients'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export default function CiPreviewEmailButton({
  incidentId, toRaw, ccRaw, bccRaw, groups, className,
}: {
  incidentId: string
  toRaw?: string
  ccRaw?: string
  bccRaw?: string
  groups?: RecipientPrefs
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title="See the email exactly as it would be sent, without sending it"
        className={cn(TAP_MD, 'px-2 py-1 text-xs rounded-md border border-border text-muted-foreground hover:bg-muted', className)}
      >
        Preview email
      </button>
      {open && (
        <CiEmailPreviewDialog open onClose={close} incidentId={incidentId} toRaw={toRaw} ccRaw={ccRaw} bccRaw={bccRaw} groups={groups} />
      )}
    </>
  )
}
