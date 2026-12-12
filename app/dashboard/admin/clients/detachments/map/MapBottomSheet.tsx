'use client'
import { useEffect, useRef } from 'react'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { cn } from '@/lib/utils'
import { TAP_ICON_MD } from '@/lib/ui/tap-target'

export function MapBottomSheet({
  open,
  onClose,
  children,
}: {
  open: boolean
  onClose: () => void
  children: React.ReactNode
}) {
  const panelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, onClose])

  useFocusTrap(open, panelRef)

  useEffect(() => {
    if (!open) return
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = prev }
  }, [open])

  if (!open) return null
  return (
    <div
      className="fixed inset-0 z-[1100] bg-black/40 flex items-end"
      onClick={onClose}
      data-testid="map-bottom-sheet-overlay"
      // tap-ok: full-screen backdrop — the sheet panel below is the real target
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="Detachment details"
        data-testid="map-bottom-sheet"
        className="bg-white w-full max-h-[70dvh] overflow-y-auto p-4 rounded-t-2xl shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="relative mb-3">
          <div className="mx-auto h-1.5 w-10 rounded-full bg-gray-300" aria-hidden="true" />
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className={cn(TAP_ICON_MD, 'absolute right-0 top-0 -mt-1 inline-flex items-center justify-center rounded-md text-gray-500 hover:bg-gray-100')}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg>
          </button>
        </div>
        {children}
      </div>
    </div>
  )
}
