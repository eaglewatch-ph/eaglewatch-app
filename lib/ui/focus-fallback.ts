// lib/ui/focus-fallback.ts
//
// Move focus to the first candidate that can actually take it, VERIFIED by
// reading document.activeElement afterwards, then #main-content. Used when the
// element focus should return to may be gone (row left the list), disabled
// (status became terminal) or hidden (hamburger past md).
export function canTakeFocus(el: HTMLElement | null | undefined): el is HTMLElement {
  if (!el || !el.isConnected) return false
  if ((el as HTMLButtonElement).disabled) return false
  return el.getClientRects().length > 0
}

export function focusFirstAvailable(candidates: Array<HTMLElement | null | undefined>): HTMLElement | null {
  for (const el of [...candidates, document.getElementById('main-content')]) {
    if (!canTakeFocus(el)) continue
    el.focus({ preventScroll: true })
    if (document.activeElement === el) return el
  }
  return null
}
