'use client'

// components/dashboard/QuickCreateFab.tsx
//
// Mobile-only quick-create floating action button. Renders a circular
// FAB at the bottom-right on `<md` screens. Tapping it expands a
// vertical stack of up to three actions (Guard Request, Guard Movement,
// NC Tag). Hidden on desktop — the Launchpad covers the same surface
// on larger screens. RBAC-gated via `filterByAccess`; if zero actions
// are visible to the viewer, the FAB doesn't render at all.
//
// Mounted in `app/dashboard/admin/layout.tsx` so it's available on
// every admin page, not just the dashboard landing.

import { useState, useEffect, useRef } from 'react'
import Link from 'next/link'
import { filterByAccess } from '@/lib/dashboard/launchpad/access'
import { ROUTES } from '@/lib/dashboard/launchpad/routes'
import type { AdminAccess, LaunchpadItem } from '@/lib/dashboard/launchpad/types'
import { cn } from '@/lib/utils'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { moveMenuFocus } from '@/lib/ui/menu-keys'

const FAB_ACTIONS: LaunchpadItem[] = [
  {
    key: 'fab-guard-request',
    label: 'Guard Request',
    icon: '📝',
    href: ROUTES.guardRequest,
    borderClass: 'border-blue-500',
    kind: 'file',
    requires: 'deployment',
  },
  {
    key: 'fab-guard-movement',
    label: 'Guard Movement',
    icon: '🚚',
    href: ROUTES.guardMovement,
    borderClass: 'border-blue-500',
    kind: 'file',
    requires: 'deployment',
  },
  {
    key: 'fab-nc-tag',
    label: 'NC Tag',
    icon: '⚠',
    href: ROUTES.ncTagNew,
    borderClass: 'border-rose-500',
    kind: 'file',
    requires: 'discipline',
  },
]

interface Props {
  access: AdminAccess
}

export default function QuickCreateFab({ access }: Props) {
  const [open, setOpen] = useState(false)
  const wrapperRef = useRef<HTMLDivElement>(null)
  const fabRef = useRef<HTMLButtonElement>(null)
  const firstActionRef = useRef<HTMLAnchorElement>(null)

  const visible = filterByAccess(FAB_ACTIONS, access)

  useEffect(() => {
    if (!open) return

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false)
        fabRef.current?.focus()
      }
    }
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node
      if (!wrapperRef.current?.contains(target)) {
        setOpen(false)
      }
    }

    document.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onPointerDown)
    // Focus the first action when the menu opens — improves keyboard /
    // screen-reader UX. Wrapped in a microtask so it runs after the DOM
    // commits the new menu.
    queueMicrotask(() => firstActionRef.current?.focus())

    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('pointerdown', onPointerDown)
    }
  }, [open])

  if (visible.length === 0) return null

  return (
    <div
      ref={wrapperRef}
      className={`fixed bottom-[max(1rem,env(safe-area-inset-bottom))] right-4 ${open ? 'z-50' : 'z-40'} flex flex-col items-end gap-2 md:hidden`}
    >
      {open && (
        <div
          id="quick-fab-actions"
          role="menu"
          className="flex flex-col gap-2 items-end transition-opacity duration-200"
          onKeyDown={(e) => {
            if (e.key === 'Tab') {
              e.preventDefault()
              setOpen(false)
              fabRef.current?.focus()
              return
            }
            const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]'))
            if (moveMenuFocus(e.key, items)) e.preventDefault()
          }}
        >
          {visible.map((item, idx) => (
            <Link
              key={item.key}
              href={item.href ?? '#'}
              role="menuitem"
              tabIndex={-1}
              ref={idx === 0 ? firstActionRef : null}
              onClick={() => setOpen(false)}
              className={`flex items-center gap-2 rounded-full bg-white px-4 py-2 text-sm font-medium text-slate-800 shadow-lg border-l-[3px] ${TAP_ALWAYS} ${item.borderClass} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500`}
            >
              <span aria-hidden>{item.icon}</span>
              <span>{item.label}</span>
            </Link>
          ))}
        </div>
      )}
      <button
        ref={fabRef}
        type="button"
        aria-label="Quick actions"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls="quick-fab-actions"
        onClick={() => setOpen((o) => !o)}
        className="h-14 w-14 rounded-full bg-blue-600 text-white text-2xl shadow-xl flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-300 active:bg-blue-700 transition-colors duration-200"
      >
        {open ? '×' : '⊕'}
      </button>
    </div>
  )
}
