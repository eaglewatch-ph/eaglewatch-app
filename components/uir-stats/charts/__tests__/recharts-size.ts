// components/uir-stats/charts/__tests__/recharts-size.ts
//
// 🚨 A RECHARTS RENDER TEST IS VACUOUS UNLESS THE CONTAINER HAS A SIZE.
// jsdom reports every element as 0x0; ChartContainer's <ResponsiveContainer> then
// renders nothing at all (recharts even warns `width(0) and height(0)`), so the
// component under test never executes and the test passes green having proved
// nothing. That is exactly how the TreemapChart crash survived review.
//
/**
 * `sizeRecharts()` stubs offsetWidth/offsetHeight/getBoundingClientRect and
 * ResizeObserver for the whole file, and returns the teardown. EVERY test using it
 * must still assert that marks were actually painted before asserting anything about
 * them — the mark count is the positive control on the harness itself.
 *
 * 🚨 A CHART WITH A LEGEND NEEDS `measure`. The blanket stub reports EVERY element as
 * W x H, and recharts measures its legend wrapper with `getBoundingClientRect` and
 * subtracts that from the plot — so a legend "400px tall" leaves the plot area exactly
 * 0 high, recharts draws no bars at all, and the mark count catches it. Pass `measure`
 * to give named elements a realistic box: e.g.
 *   sizeRecharts(640, 400, (el) => el.classList.contains('recharts-legend-wrapper') ? { width: 640, height: 24 } : null)
 * Returning `null` falls through to the blanket W x H.
 *
 * 🚨 …AND AN ANIMATED BAR PAINTS NOTHING ON ITS FIRST FRAME. recharts 3 defaults
 * `isAnimationActive` to `'auto'`, which means "on unless the user prefers reduced
 * motion" — and jsdom has no `window.matchMedia`, so it reads as "on", the opening frame
 * is a zero-height rect, and recharts' own Rectangle returns `null` for a zero box. The
 * chart renders its axes, its legend and two EMPTY `.recharts-bar-rectangle` groups, which
 * is indistinguishable from a chart that drew its bars unless you count marks. So the stub
 * below reports `prefers-reduced-motion: reduce`, which resolves `'auto'` to off and paints
 * the final frame immediately. A chart that pins `isAnimationActive={false}` itself (the
 * UIR waterfall) never needed this and is unaffected.
 */
export function sizeRecharts(
  W = 640,
  H = 400,
  measure?: (el: Element) => { width: number; height: number } | null,
): () => void {
  const origRO = globalThis.ResizeObserver
  const origRect = HTMLElement.prototype.getBoundingClientRect
  const origMatchMedia = window.matchMedia
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => W })
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => H })
  HTMLElement.prototype.getBoundingClientRect = function () {
    const m = measure?.(this) ?? { width: W, height: H }
    return { width: m.width, height: m.height, top: 0, left: 0, right: m.width, bottom: m.height, x: 0, y: 0, toJSON() {} } as DOMRect
  }
  window.matchMedia = ((query: string) => ({
    matches: query.includes('prefers-reduced-motion'),
    media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
  globalThis.ResizeObserver = class {
    private cb: ResizeObserverCallback
    constructor(cb: ResizeObserverCallback) { this.cb = cb }
    observe(el: Element) {
      this.cb([{ target: el, contentRect: { width: W, height: H } } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver)
    }
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
  return () => {
    globalThis.ResizeObserver = origRO
    HTMLElement.prototype.getBoundingClientRect = origRect
    window.matchMedia = origMatchMedia
  }
}
