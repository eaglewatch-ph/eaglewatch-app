// lib/hooks/use-drawer-focus.ts
//
// Captures the trigger element at open time and restores focus to it when
// the drawer / dialog closes. Used by overlays whose open state is driven
// by parent state (not by a Radix `<Trigger>` child) — without this, Radix
// has no element reference to restore focus to and the focus ring lands on
// `<body>`, breaking the keyboard flow.
//
// Two integration shapes:
//
//   1. Radix overlay (Sheet / Dialog / etc.): wire `handleCloseAutoFocus`
//      into the `<*Content>` element's `onCloseAutoFocus` prop. Capture
//      the trigger in the click handler right before flipping open state.
//
//        const focus = useDrawerFocus()
//        <button onClick={(e) => { focus.captureTrigger(e.currentTarget); setOpen(true) }}>...</button>
//        <Sheet open={open} onOpenChange={setOpen}>
//          <SheetContent onCloseAutoFocus={focus.handleCloseAutoFocus}>...</SheetContent>
//        </Sheet>
//
//   2. Hand-rolled overlay (own state, own DOM): call `restore()` from a
//      useEffect that watches the open flag.
//
//        const focus = useDrawerFocus()
//        useEffect(() => { if (!open) focus.restore() }, [open])
//
// `captureTrigger` accepts an optional element. If omitted, it falls back
// to `document.activeElement`, which works whenever the trigger element
// holds keyboard focus at click time (true in most cases).

'use client'

import { useCallback, useRef } from 'react'
import type { RefObject } from 'react'

export type UseDrawerFocus = {
  /** Capture the focused element. Call in the trigger's onClick right
   *  before flipping the open state. Pass `e.currentTarget` for the most
   *  reliable result; otherwise the hook reads `document.activeElement`. */
  captureTrigger: (element?: HTMLElement | null) => void
  /** Ready-made handler for Radix `onCloseAutoFocus` props. Prevents
   *  Radix's default body-focus, then focuses the captured element. */
  handleCloseAutoFocus: (e: Event) => void
  /** Imperative refocus. Use for non-Radix overlays from a useEffect on
   *  the open flag. */
  restore: () => void
  /** The captured trigger element ref. Pass through to consumers that
   *  expect `triggerRef: RefObject<HTMLElement | null>`. */
  triggerRef: RefObject<HTMLElement | null>
}

export function useDrawerFocus(): UseDrawerFocus {
  const triggerRef = useRef<HTMLElement | null>(null)

  const captureTrigger = useCallback((element?: HTMLElement | null) => {
    if (element) {
      triggerRef.current = element
      return
    }
    const active = typeof document !== 'undefined' ? document.activeElement : null
    triggerRef.current = active instanceof HTMLElement ? active : null
  }, [])

  const restore = useCallback(() => {
    const el = triggerRef.current
    if (el && typeof el.focus === 'function') el.focus()
  }, [])

  const handleCloseAutoFocus = useCallback((e: Event) => {
    const el = triggerRef.current
    if (el && typeof el.focus === 'function') {
      e.preventDefault()
      el.focus()
    }
  }, [])

  return { captureTrigger, handleCloseAutoFocus, restore, triggerRef }
}
