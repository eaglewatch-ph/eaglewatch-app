/**
 * Prints one poster of this page. Without the mark, the browser's own Print gives every poster, a sheet each
 * (the print rules are in page.tsx).
 */
export function printPoster(card: HTMLElement | null) {
  if (card) {
    card.setAttribute('data-print-only', '')
    window.addEventListener('afterprint', () => card.removeAttribute('data-print-only'), { once: true })
  }
  window.print()
}
