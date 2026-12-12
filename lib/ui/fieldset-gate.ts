// Helpers for living with the `<fieldset disabled={!canEdit}>` write gate.
//
// Admin pages gate edits by wrapping a region in a disabled fieldset, and a
// disabled fieldset disables EVERY native form control among its descendants —
// buttons included. That is right for writes and wrong for the read-only
// affordances that end up in the same region: expand/collapse headers, a
// "view history" trigger, a photo viewer. A view-only admin could then open
// nothing (the McDo Manpower SA headers, #1193).
//
// Two tools, for the two shapes of the problem:
//
// - `ungatedButtonProps(onPress)` — for a READ affordance that must stay live
//   inside a gated region: spread it on a non-form element (a <span>) instead
//   of using a <button>. Keyboard parity with a native button: focusable,
//   Enter and Space activate. A dialog it opens must also be portalled out of
//   the region, or the dialog's own buttons are disabled.
//
// - `isInDisabledFieldset(el)` — for a WRITE popover opened by a non-form
//   trigger (a clickable <td>/<div>): fieldset gating cannot reach that
//   trigger, so it would open a popover whose every control is disabled.
//   Check this before opening instead.

import type { KeyboardEvent, MouseEvent } from 'react'

export function ungatedButtonProps(onPress: (el: HTMLElement) => void) {
  return {
    role: 'button' as const,
    tabIndex: 0,
    onClick: (e: MouseEvent<HTMLElement>) => onPress(e.currentTarget),
    onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
      // Only keys aimed at this element — not ones bubbling up from a control
      // nested inside it (e.g. a button in a section header's right slot).
      if (e.target !== e.currentTarget) return
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        onPress(e.currentTarget)
      }
    },
  }
}

export function isInDisabledFieldset(el: Element | null | undefined): boolean {
  return !!el?.closest('fieldset:disabled')
}
