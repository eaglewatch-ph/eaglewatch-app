'use client'

import { useQuickFile } from '@/components/quick-file/use-quick-file'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/** "+ New movement" — opens the existing quick-file modal with no guard picked (the modal's picker chooses). Editors only. */
export default function NewMovementButton({ detachments }: { detachments: { id: string; name: string }[] }) {
  const quickFile = useQuickFile()
  return (
    <button
      type="button"
      onClick={() => quickFile.open({ kind: 'movement', audience: 'admin', scope: { mode: 'admin' }, detachments })}
      className={cn(TAP_MD, 'h-10 rounded-lg bg-blue-600 px-4 text-sm font-semibold text-white hover:bg-blue-700')}
    >
      + New movement
    </button>
  )
}
