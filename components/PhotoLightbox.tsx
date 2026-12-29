'use client'

import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { useDrawerFocus } from '@/lib/hooks/use-drawer-focus'
import { ungatedButtonProps } from '@/lib/ui/fieldset-gate'

export default function PhotoLightbox({
  src,
  alt,
  children,
  className,
}: {
  src: string
  alt?: string
  children: React.ReactNode
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const focus = useDrawerFocus()

  useEffect(() => {
    if (!open) {
      // After the lightbox unmounts, return focus to the trigger so the
      // keyboard flow resumes where it left off. Skip on the initial mount
      // (when triggerRef is still null) so we don't yank focus to body.
      if (focus.triggerRef.current) focus.restore()
      return
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false)
    }
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    document.addEventListener('keydown', onKey)
    return () => {
      document.body.style.overflow = prev
      document.removeEventListener('keydown', onKey)
    }
  }, [open, focus])

  // No readable photo: the child is shown as it is, with nothing to open.
  if (!src) return <>{children}</>

  return (
    <>
      {/* Not a <button>, and the dialog is portalled: viewing a photo is a
          read, but thumbnails sit inside <fieldset disabled={!canEdit}> write
          gates (the DAR evidence cells), which disable every native control —
          the trigger and the dialog's Close button alike. */}
      <span
        {...ungatedButtonProps((el) => { focus.captureTrigger(el); setOpen(true) })}
        className={`block w-full p-0 m-0 bg-transparent border-0 cursor-zoom-in text-left rounded outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${className ?? ''}`}
        aria-label="View full photo"
      >
        {children}
      </span>

      {open && createPortal(
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-[100] bg-black/90 flex items-center justify-center p-4 sm:p-8"
          onClick={() => setOpen(false)}
        >
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              setOpen(false)
            }}
            className="absolute top-3 right-3 w-10 h-10 rounded-full bg-white/10 hover:bg-white/25 text-white text-2xl leading-none flex items-center justify-center"
            aria-label="Close"
          >
            ×
          </button>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={src}
            alt={alt ?? ''}
            onClick={(e) => e.stopPropagation()}
            className="max-w-full max-h-full object-contain rounded-lg shadow-2xl"
          />
        </div>,
        document.body,
      )}
    </>
  )
}
