// components/admin/deployment-stats/__tests__/overlay-labels.ts
//
// Reads the import-line labels the stats charts drew (chart-overlays.tsx), so a test can say where
// a label sits relative to ITS line: the drawn <text>'s x / y / anchor against the reference line's
// x and the plot's top. The two charts share the same overlays, so they share these.

/** The drawn <text> whose content is exactly `text`, or null. */
export function labelNamed(container: HTMLElement, text: string): SVGTextElement | null {
  return (Array.from(container.querySelectorAll('text')).find((t) => t.textContent === text) ?? null) as SVGTextElement | null
}

/** x of each vertical reference line, in DOM order (the imports, ascending). */
export function importLineXs(container: HTMLElement): number[] {
  return Array.from(container.querySelectorAll('.recharts-reference-line line')).map((l) => Number(l.getAttribute('x1')))
}

/** The plot's top edge: where a vertical reference line ends. */
export function plotTop(container: HTMLElement): number {
  const line = container.querySelector('.recharts-reference-line line')
  return Math.min(Number(line?.getAttribute('y1')), Number(line?.getAttribute('y2')))
}

/** Where a label sits against its line: sideways (negative = left of the line) and down from the plot's top. */
export function labelOffsets(container: HTMLElement, text: string, lineX: number) {
  const el = labelNamed(container, text)
  if (!el) return null
  return {
    dx: Number(el.getAttribute('x')) - lineX,
    dy: Number(el.getAttribute('y')) - plotTop(container),
    anchor: el.getAttribute('text-anchor'),
  }
}

/** The date-style import labels drawn ("Import 24 Oct" or "24 Oct"), as their <text> elements. */
export function dateLabels(container: HTMLElement): SVGTextElement[] {
  return (Array.from(container.querySelectorAll('text')) as SVGTextElement[]).filter((t) =>
    /^(Import )?\d{1,2} [A-Z][a-z]{2}(, \d{1,2} [A-Z][a-z]{2})*$/.test(t.textContent ?? ''))
}

/** Makes every element report `px` as its clientWidth (jsdom reports 0), which is what the charts'
 *  wrapper measurement reads; returns the undo. The charts' ResizeObserver is the stub from
 *  sizeRecharts(), which calls back on observe. */
export function wrapperWidth(px: number): () => void {
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => px })
  return () => {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth
  }
}
