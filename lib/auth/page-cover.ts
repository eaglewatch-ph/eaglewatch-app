// The account-mismatch cover (components/auth/SessionExpiryGuard.tsx) marks itself with this attribute while it is up.
//
// Why a page handler needs to ask: the cover stops keys at the window in the capture phase, but stopPropagation cannot
// silence another listener on the SAME target. A page handler registered on window with capture (Escape-to-close of a
// dialog, say) still runs, and would close the previous user's dialog and drop what was typed in it. Such a handler
// returns early when `isPageCovered()` is true. Presence of the element is the source of truth, so there is no flag to
// leave stale when the cover unmounts. Handlers on document or below need nothing: the cover's window listener runs first.
export const PAGE_COVER_ATTR = 'data-account-mismatch-cover'

export function isPageCovered(): boolean {
  return typeof document !== 'undefined' && document.querySelector(`[${PAGE_COVER_ATTR}]`) !== null
}
