// lib/ui/reveal-in-scroller.ts
//
// Scroll one scroll container so `target` is in view, centred, but only when
// it is not already fully visible — a list the user scrolled themselves keeps
// its position. Sets the container's own scrollTop rather than calling
// scrollIntoView(), which also scrolls every ancestor (the page under a
// modal drawer included).

/** Returns whether it scrolled. */
export function revealInScroller(scroller: HTMLElement, target: Element): boolean {
  const box = scroller.getBoundingClientRect()
  const el = target.getBoundingClientRect()
  if (el.top >= box.top && el.bottom <= box.bottom) return false
  const offset = el.top - box.top - (box.height - el.height) / 2
  scroller.scrollTop = Math.max(0, scroller.scrollTop + offset)
  return true
}
