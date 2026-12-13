'use client'
// lib/use-focus-trap.ts
// Trap keyboard focus inside an open modal/sheet (WCAG 2.4.3), move focus in
// on open, and restore it to the opener on close. The hand-rolled aria-modal
// dialogs across the app don't get this for free (unlike the Radix ui/dialog),
// so they share this hook.
//
// Usage:
//   const ref = useRef<HTMLDivElement>(null)
//   useFocusTrap(open, ref)        // `open` = the boolean gating the dialog
//   <div ref={ref} role="dialog" aria-modal="true"> … </div>
// For a component that only mounts while open, pass `true`.
// Nested traps: the innermost owns Tab and is the only one that restores focus
// on close; use isTopFocusTrap() to gate your own Escape.
// Radix layers: a Radix Dialog / AlertDialog opened ABOVE a trapped surface (a
// confirm over a hand-rolled modal) runs its own FocusScope. The trap yields
// Tab while one is open — see radixLayerAbove() for exactly what "above" means
// and the one case it does not support.

import { useEffect, useState } from 'react'

const FOCUSABLE =
  'a[href], summary, button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'

// Active traps, innermost last. Only the innermost handles Tab, so a dialog
// opened over another trapped surface (shortcut help over the phone drawer)
// doesn't have its focus pulled back underneath. Surfaces with their own Escape
// handler ask isTopFocusTrap() so one Escape closes only the top layer.
const stack: HTMLElement[] = []

/** True when `el` is the innermost active focus trap. */
export function isTopFocusTrap(el: HTMLElement | null): boolean {
  return !!el && stack[stack.length - 1] === el
}

/** True when a custom trap other than `except` is the innermost active one. */
export function hasActiveFocusTrap(except?: HTMLElement | null): boolean {
  const top = stack[stack.length - 1]
  return !!top && top !== except
}

// True when an OPEN Radix layer sits above `c`: it is open, is neither inside nor
// around the container, and FOLLOWS it in document order. Radix portals append to
// <body> when they open, so a layer opened after the trap is mounted always
// follows it.
//
// Encoded assumption: a Radix layer already open UNDERNEATH a later hand-rolled
// trap is NOT supported. Its portal is also a <body> child that follows the
// container in DOM order, so the trap would yield to a layer it actually sits
// above. That case is already broken today — the lower FocusScope stays trapped
// and fights the hand-rolled trap for focus — so nothing regresses.
// A Radix layer that CONTAINS the container (a trap rendered inside a Dialog)
// is the trap's own host, not a layer above it, so the trap keeps wrapping.
// Known side effect: Radix Popover content also carries role="dialog" (popover
// 1.1.x), so an open Popover portaled outside a trapped modal makes the trap
// yield Tab too. Acceptable: a non-modal Popover dismisses on focus-out, and
// the trap resumes the moment it closes.
const RADIX_LAYER = '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]'
const radixLayerAbove = (c: HTMLElement) =>
  Array.from(document.querySelectorAll<HTMLElement>(RADIX_LAYER)).some(
    (el) => !c.contains(el) && !el.contains(c) && !!(c.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING),
  )

const currentFocus = () => (typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null))

export function useFocusTrap(active: boolean, ref: React.RefObject<HTMLElement | null>) {
  // The opener is read DURING RENDER (and again whenever `active` flips on), not
  // in the effect: a child's autoFocus runs at commit, before this passive effect,
  // so by effect time document.activeElement is already the dialog's own input and
  // focus would never go back to the real opener.
  const [opener, setOpener] = useState<HTMLElement | null>(() => (active ? currentFocus() : null))
  const [wasActive, setWasActive] = useState(active)
  if (active !== wasActive) {
    setWasActive(active)
    setOpener(active ? currentFocus() : null)
  }

  useEffect(() => {
    if (!active) return
    const container = ref.current
    if (!container) return
    stack.push(container)

    // Never treat something inside the dialog as the opener. Effect-time focus is
    // only a fallback for when nothing was captured at render.
    const outside = (el: HTMLElement | null) => (el && !container.contains(el) ? el : null)
    const returnTo = outside(opener) ?? outside(currentFocus())
    const focusables = () =>
      Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el) => el.offsetParent !== null || el === document.activeElement,
      )

    // Move focus inside — but don't steal it from a deliberate autoFocus that
    // already landed within the dialog.
    if (!container.contains(document.activeElement)) {
      const first = focusables()[0]
      if (first) first.focus()
      else {
        container.setAttribute('tabindex', '-1')
        container.focus()
      }
    }

    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== 'Tab') return
      if (stack[stack.length - 1] !== container) return
      if (radixLayerAbove(container!)) return
      const f = focusables()
      if (f.length === 0) {
        e.preventDefault()
        return
      }
      const first = f[0]
      const last = f[f.length - 1]
      const el = document.activeElement as HTMLElement | null
      const inside = !!el && container!.contains(el)
      if (e.shiftKey) {
        // The container itself can hold focus (tabIndex -1, e.g. after a click on its heading): Shift+Tab from it would leave the dialog backwards.
        if (el === first || el === container || !inside) {
          e.preventDefault()
          last.focus()
        }
      } else if (el === last || !inside) {
        e.preventDefault()
        first.focus()
      }
    }

    // Capture phase so the wrap runs before any inner Tab handler.
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      const wasTop = stack[stack.length - 1] === container
      const at = stack.lastIndexOf(container)
      if (at >= 0) stack.splice(at, 1)
      // Restore focus to whatever opened the dialog (if it's still around) — but
      // only when this was the top trap (closing a lower layer must not pull focus
      // out of the layer above it) and only when focus is still ours or lost to
      // <body>: if something else took it (a dialog that replaced this one and
      // autofocused its own field), leave it there.
      const at2 = document.activeElement
      const focusIsOurs = !at2 || at2 === document.body || container.contains(at2)
      if (wasTop && focusIsOurs && returnTo && document.contains(returnTo) && typeof returnTo.focus === 'function') {
        returnTo.focus()
      }
    }
  }, [active, ref, opener])
}
