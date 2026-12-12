'use client'

import { useEffect, useState } from 'react'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { ungatedButtonProps } from '@/lib/ui/fieldset-gate'

const STORAGE_PREFIX = 'eaglewatch.roster.collapsed.v2.'

// Section open/closed state persists per id in localStorage so a supervisor's
// preference survives navigation. Per-section default (`defaultCollapsed`)
// applies only when no stored preference exists yet.
function useCollapsedState(id: string, defaultCollapsed: boolean, forceOpen: boolean): [boolean, (next: boolean) => void] {
  const [collapsed, setCollapsed] = useState(forceOpen ? false : defaultCollapsed)

  useEffect(() => {
    if (forceOpen) {
      // A deep-link wants this section open regardless of stored preference.
      setCollapsed(false)
      return
    }
    try {
      const stored = window.localStorage.getItem(STORAGE_PREFIX + id)
      if (stored === '1') setCollapsed(true)
      else if (stored === '0') setCollapsed(false)
      // else: keep the defaultCollapsed value already set in useState
    } catch {
      // localStorage may be unavailable (private mode, etc.) — defaults are fine.
    }
  }, [id, forceOpen])

  function update(next: boolean) {
    setCollapsed(next)
    try {
      // Store the explicit choice so default doesn't override on next visit.
      window.localStorage.setItem(STORAGE_PREFIX + id, next ? '1' : '0')
    } catch {
      // ignore
    }
  }

  return [collapsed, update]
}

export default function CollapsibleSection({
  id,
  title,
  count,
  rightSlot,
  defaultCollapsed = false,
  forceOpen = false,
  children,
}: {
  id: string
  title: string
  count?: number
  rightSlot?: React.ReactNode
  defaultCollapsed?: boolean
  forceOpen?: boolean
  children: React.ReactNode
}) {
  const [collapsed, setCollapsed] = useCollapsedState(id, defaultCollapsed, forceOpen)
  return (
    <section>
      {/* Not a <button>: the Supervisor profile tab renders these sections
          inside its <fieldset disabled={!canEdit}> write gate, which would
          disable a native button — and a collapsed section could then never be
          reopened by a view-only admin. Expand/collapse is pure UI state. */}
      <div
        {...ungatedButtonProps(() => setCollapsed(!collapsed))}
        className={`w-full flex items-center justify-between gap-2 mb-2 text-left group cursor-pointer rounded outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${TAP_ALWAYS}`}
        aria-expanded={!collapsed}
      >
        <span className="flex items-center gap-2">
          <span className={`text-gray-400 text-xs transition-transform ${collapsed ? '' : 'rotate-90'}`} aria-hidden>
            ▸
          </span>
          <span className="text-sm font-semibold text-gray-700 uppercase tracking-wide group-hover:text-gray-900">
            {title}
          </span>
          {typeof count === 'number' && (
            <span className="text-gray-400 text-sm font-normal normal-case tracking-normal">({count})</span>
          )}
        </span>
        {rightSlot && <span onClick={(e) => e.stopPropagation()}>{rightSlot}</span>}
      </div>
      {!collapsed && <div>{children}</div>}
    </section>
  )
}
