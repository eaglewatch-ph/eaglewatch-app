// components/admin/deployment-stats/__tests__/phone-viewport.ts
//
// Makes `useIsMobile()` read a phone-width viewport. jsdom has no matchMedia; sizeRecharts() stubs
// one that only answers `prefers-reduced-motion`, so a `(max-width: …)` query reads false. This
// wraps whatever matchMedia is installed, flips the max-width queries to true, and returns the
// undo — call it AFTER sizeRecharts() and undo it in a `finally`/afterEach.
export function phoneViewport(): () => void {
  const prev = window.matchMedia
  window.matchMedia = ((query: string) => {
    const mql = prev(query)
    return query.includes('max-width') ? { ...mql, matches: true } : mql
  }) as typeof window.matchMedia
  return () => {
    window.matchMedia = prev
  }
}
