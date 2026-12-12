/** "Review suggestions": bring the page's `#ai-grammar-panel` wrapper into view AND move focus into it, so a keyboard /
 *  screen-reader user lands there too. Runs in a frame so the scroll is measured after the confirmation alert above the
 *  panel has gone (measured while it is still there, the page lands ~82 px past the panel). The wrapper carries
 *  `tabIndex={-1}`; `preventScroll` leaves the smooth scroll to `scrollIntoView`. Shared by the UIR decision bar and the CI detail page. */
export function focusAiPanel(): void {
  requestAnimationFrame(() => {
    const panel = document.getElementById('ai-grammar-panel')
    panel?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    panel?.focus({ preventScroll: true })
  })
}
