'use client'

// lib/ui/body-scroll-lock.ts
//
// Ref-counted body scroll lock for surfaces that can be open at the same time
// (the phone nav drawer, the shortcut help dialog over it). Each used to save
// and restore body.style.overflow itself; closed out of order, the last one to
// close restored 'hidden' and left the page unscrollable. The first lock saves
// the original value; the last release restores it. Other dialogs still lock
// by hand; move them here when touched.

let count = 0
let saved = ''

/** Locks body scroll; returns the release (idempotent). */
export function lockBodyScroll(): () => void {
  if (count === 0) {
    saved = document.body.style.overflow
    document.body.style.overflow = 'hidden'
  }
  count++
  let released = false
  return () => {
    if (released) return
    released = true
    count--
    if (count === 0) document.body.style.overflow = saved
  }
}
