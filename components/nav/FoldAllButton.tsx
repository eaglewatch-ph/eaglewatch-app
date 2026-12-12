'use client'

import { ChevronsDownUp, ChevronsUpDown } from 'lucide-react'
import { TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useNavGroupMemory, useNavGroupState } from './NavGroupMemory'
import { FOLD_SHORTCUT } from './useFoldShortcut'

/** One icon button, two faces: the action it will take. Desktop only — the
 *  phone header has no room, and phone users tap groups directly. */
export default function FoldAllButton() {
  const { canCollapse, groupCount } = useNavGroupState()
  const { collapseAll, expandAll } = useNavGroupMemory()
  if (groupCount < 2) return null
  const label = canCollapse ? 'Collapse all sidebar groups' : 'Expand all sidebar groups'
  const Icon = canCollapse ? ChevronsDownUp : ChevronsUpDown
  return (
    <button
      type="button"
      onClick={canCollapse ? collapseAll : expandAll}
      aria-label={label}
      aria-keyshortcuts="Alt+Shift+C"
      title={`${label} (${FOLD_SHORTCUT})`}
      className={cn(
        TAP_ICON_MD,
        'hidden md:inline-flex md:p-1 ml-auto shrink-0 items-center justify-center rounded text-gray-500 hover:bg-gray-100 hover:text-gray-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500',
      )}
    >
      <Icon className="size-4" aria-hidden="true" />
    </button>
  )
}
