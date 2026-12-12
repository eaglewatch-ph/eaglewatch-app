'use client'

// components/deployment/FileForGuardModal.tsx
//
// Shared modal shell for the two "file something for a guard" admin flows:
//   - + New Movement   (guard-movement queue)
//   - + New Request    (guard-request queue)
//
// Both render: a centered, mobile-friendly card on a dimmed backdrop, with a
// header (title + optional guard subtitle + 44×44 close) and a scrollable
// body. Keeping the chrome here means the two flows can't drift apart again.
//
// Backdrop click + Escape close. The body is the caller's content (guard
// picker → type selector → fields). Footers are part of the body so each
// flow controls its own action row.

import { useEffect, useRef, type ReactNode } from 'react'
import { useFocusTrap } from '@/lib/use-focus-trap'

type Props = {
  open: boolean
  onClose: () => void
  title: string
  /** Optional second line under the title — typically the picked guard. */
  subtitle?: ReactNode
  children: ReactNode
  /** Tailwind max-width for the card. Defaults to a comfortable form width. */
  maxWidthClass?: string
}

export default function FileForGuardModal({
  open,
  onClose,
  title,
  subtitle,
  children,
  maxWidthClass = 'max-w-lg',
}: Props) {
  const dialogRef = useRef<HTMLDivElement>(null)
  useFocusTrap(open, dialogRef)

  // Escape closes.
  useEffect(() => {
    if (!open) return
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      // A confirm dialog layered above (QuickFile's discard prompt) owns this Escape.
      if (e.defaultPrevented || document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')) return
      onClose()
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [open, onClose])

  if (!open) return null

  return (
    <div
      className="fixed inset-0 z-50 flex items-start sm:items-center justify-center bg-black/40 p-2 sm:p-4 overflow-y-auto"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <div
        ref={dialogRef}
        className={`bg-white rounded-xl shadow-xl w-full ${maxWidthClass} my-auto max-h-[92dvh] flex flex-col overflow-hidden`}
        onMouseDown={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        {/* Header */}
        <div className="px-5 pt-4 pb-3 border-b border-gray-100 flex items-start justify-between gap-2 shrink-0">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-gray-900">{title}</h2>
            {subtitle && <div className="text-xs text-gray-400 mt-0.5">{subtitle}</div>}
          </div>
          {/* 44×44 tap target (Apple HIG) — a bare ✕ glyph is too small on a phone. */}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="shrink-0 inline-flex items-center justify-center text-gray-400 hover:text-gray-700 text-xl leading-none min-h-[44px] min-w-[44px] rounded-md hover:bg-gray-100"
          >
            ✕
          </button>
        </div>

        {/* Body (scrolls) */}
        <div className="overflow-y-auto">
          {children}
        </div>
      </div>
    </div>
  )
}
