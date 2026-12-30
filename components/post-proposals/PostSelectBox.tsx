// components/post-proposals/PostSelectBox.tsx — the grid's selection tick box, shared by the row, the card and select-all.
'use client'

import { TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/** The tick box that picks a row for the bulk bar. */
export function SelectBox({ label, checked, disabled, onChange }: { label: string; checked: boolean; disabled?: boolean; onChange: () => void }) {
  return (
    <label className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center')}>
      {/* tap-ok: native checkbox — the wrapping <label> carries TAP_ICON_MD and forwards the tap */}
      <input type="checkbox" aria-label={label} checked={checked} disabled={disabled} onChange={onChange} className="size-4" />
    </label>
  )
}
