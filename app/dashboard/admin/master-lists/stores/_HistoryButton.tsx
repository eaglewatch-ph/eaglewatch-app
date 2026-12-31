'use client'

import { useState } from 'react'
import { History } from 'lucide-react'
import BranchHistoryModal from '../_shared/BranchHistoryModal'
import { TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { ungatedButtonProps } from '@/lib/ui/fieldset-gate'

interface Props {
  detachmentId: string
  branchName: string
}

export default function HistoryButton({ detachmentId, branchName }: Props) {
  // The element that opened the panel (null = closed); it gets the focus back.
  const [opener, setOpener] = useState<HTMLElement | null>(null)

  return (
    <>
      {/* Not a <button> on purpose. Every call site renders this among the
          Master Lists write controls, which are gated by an ancestor
          <fieldset disabled> — and a disabled fieldset disables every form
          control under it. History is a READ that view-only admins are
          allowed (getSlotHistory gates on the VIEW axis), so the trigger must
          not be a form control, and the panel (a Sheet) is portalled out of
          the fieldset so its own Close button stays live. */}
      <span
        {...ungatedButtonProps(setOpener)}
        aria-label="View guard assignment history"
        title="View guard assignment history"
        className={cn(TAP_ICON_MD, 'shrink-0 text-muted-foreground hover:text-foreground transition-colors flex items-center justify-center cursor-pointer rounded outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50')}
      >
        <History aria-hidden="true" className="size-3.5" />
      </span>
      {opener && (
        <BranchHistoryModal
          detachmentId={detachmentId}
          branchName={branchName}
          onClose={() => setOpener(null)}
          returnFocusTo={opener}
        />
      )}
    </>
  )
}
