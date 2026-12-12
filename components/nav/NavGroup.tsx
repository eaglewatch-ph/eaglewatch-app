'use client'

import { useEffect, useState } from 'react'
import { usePathname } from 'next/navigation'
import { isGroupActive } from '@/lib/nav/active'
import { TAP } from '@/lib/ui/tap-target'
import { useNavFold, useNavGroupMemory } from './NavGroupMemory'

interface NavGroupProps {
  label: string
  /** List of href prefixes — the group opens when any matches the current path */
  paths: string[]
  /** Pages another group owns — they do not light or open this one (NavGroupDef.excludePaths) */
  excludePaths?: string[]
  children: React.ReactNode
  dotColor?: string
}

export default function NavGroup({ label, paths, excludePaths, children, dotColor = 'bg-blue-500' }: NavGroupProps) {
  const pathname = usePathname()
  const isAnyActive = isGroupActive(pathname, { paths, excludePaths })
  const memory = useNavGroupMemory()
  // Open when it holds the current page, or when the person left it open.
  const [open, setOpen] = useState(() => isAnyActive || memory.isSaved(label))

  // Navigating INTO the group (Cmd-K, a link in the page) opens it, so the
  // current page's link shows. Adjusted during render, not in an effect, so
  // the sidebar's scroll-to-current sees the link in the same commit.
  const [wasActive, setWasActive] = useState(isAnyActive)
  if (isAnyActive !== wasActive) {
    setWasActive(isAnyActive)
    if (isAnyActive) setOpen(true)
  }

  // Collapse / Expand all (NavGroupMemory). Adjusted during render like the
  // wasActive check above, so the whole sidebar folds in one commit.
  const fold = useNavFold()
  const [seenFold, setSeenFold] = useState(fold.n)
  if (fold.n !== seenFold) {
    setSeenFold(fold.n)
    setOpen(fold.mode === 'expand' ? true : isAnyActive || (fold.mode === 'restore' && !!fold.keep?.includes(label)))
  }

  // Live open state for the fold button's face.
  useEffect(() => { memory.report(label, open) }, [memory, label, open])
  useEffect(() => () => memory.unreport(label), [memory, label])

  function toggle() {
    const next = !open
    setOpen(next)
    memory.record(label, next)
  }

  return (
    <div>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        // The sidebar scrolls to this header when the group holding the
        // current page is collapsed (SidebarShell).
        data-nav-active={isAnyActive ? '' : undefined}
        className={`w-full flex items-center justify-between px-3 py-2 rounded-lg text-left text-sm font-medium transition-colors ${TAP} ${
          isAnyActive
            ? 'text-blue-700 bg-blue-50/60'
            : 'text-gray-600 hover:bg-gray-100 hover:text-gray-900'
        }`}
      >
        <div className="flex items-center gap-2.5">
          <span className={`w-2 h-2 rounded-full flex-shrink-0 ${dotColor}`} />
          {label}
        </div>
        <svg
          className={`w-4 h-4 text-gray-400 transition-transform flex-shrink-0 ${open ? 'rotate-180' : ''}`}
          fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      {open && (
        <div className="ml-2 mt-0.5 mb-1 space-y-0.5 border-l-2 border-gray-100 pl-3">
          {children}
        </div>
      )}
    </div>
  )
}
