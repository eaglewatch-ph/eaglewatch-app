'use client'

import { useState } from 'react'
import { createPortal } from 'react-dom'
import BranchHistoryModal from '../_shared/BranchHistoryModal'
import { TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { ungatedButtonProps } from '@/lib/ui/fieldset-gate'

interface Props {
  detachmentId: string
  branchName: string
}

export default function HistoryButton({ detachmentId, branchName }: Props) {
  const [open, setOpen] = useState(false)

  return (
    <>
      {/* Not a <button> on purpose. Every call site renders this among the
          Master Lists write controls, which are gated by an ancestor
          <fieldset disabled> — and a disabled fieldset disables every form
          control under it. History is a READ that view-only admins are
          allowed (getSlotHistory gates on the VIEW axis), so the trigger must
          not be a form control, and the dialog is portalled out of the
          fieldset so its own Close button stays live. */}
      <span
        {...ungatedButtonProps(() => setOpen(true))}
        aria-label="View guard assignment history"
        title="View guard assignment history"
        className={cn(TAP_ICON_MD, 'text-gray-400 hover:text-blue-600 transition-colors flex items-center justify-center cursor-pointer rounded outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}
      >
        <svg aria-hidden className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
        </svg>
      </span>
      {open && createPortal(
        <BranchHistoryModal
          detachmentId={detachmentId}
          branchName={branchName}
          onClose={() => setOpen(false)}
        />,
        document.body,
      )}
    </>
  )
}
