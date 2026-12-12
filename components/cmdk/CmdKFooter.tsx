// components/cmdk/CmdKFooter.tsx
'use client'

import { useEffect, useRef, useState } from 'react'
import { useCommandState } from 'cmdk'
import { useOptionalFavourites } from '@/components/nav/FavouritesProvider'
import { highlightedPageHref, highlightedPageLabel } from './CmdKItem'
import { useCmdK } from './CmdKProvider'
import { scopesForPages } from '@/lib/cmdk/scoped-query'
import { pinnedIdFromValue } from '@/lib/cmdk/pinned-value'
import { TAP_MD } from '@/lib/ui/tap-target'
import { formatModChord, TOUCH_HIDDEN, usePlatformModKey } from '@/lib/ui/platform'

/** Must render inside cmdk's <Command> (reads the highlighted row from its store). */
export function CmdKFooter() {
  const { pages, entitySearch, entityMode, pinnedSiteName, unpinSite, isUnpinPending } = useCmdK()
  // The chords as printed on this device ('Ctrl' until it is known: server + first render).
  const mod = usePlatformModKey()
  const apple = mod === '⌘'
  const highlighted = useCommandState((s) => s.value)
  const fav = useOptionalFavourites()
  const shortcutLabel = formatModChord(mod, 'D')
  const rootRef = useRef<HTMLDivElement>(null)
  // The highlighted PAGE row's canonical href (rows carry data-page-href), read
  // from the DOM once cmdk has moved its selection marker.
  const [pageHref, setPageHref] = useState<string | null>(null)
  const [pageLabel, setPageLabel] = useState<string | null>(null)
  useEffect(() => {
    const root = fav?.persist ? (rootRef.current?.closest('[cmdk-root]') ?? null) : null
    setPageHref(highlightedPageHref(root))
    setPageLabel(highlightedPageLabel(root))
  }, [highlighted, fav?.persist])
  // Hint only the per-site keywords this viewer can use (see scoped-query.ts) —
  // and only when entity search is on, like CmdKResults, or the hint would
  // advertise a search that does nothing.
  // Per-site scopes and pins are admin-mode features; portal mode searches its own sites only.
  const adminEntities = entitySearch && entityMode === 'admin'
  const scopeWords = adminEntities ? scopesForPages(pages.map((p) => p.href)).map((s) => s.keywords[0]) : []
  const pinId = adminEntities ? pinnedIdFromValue(highlighted) : null
  // The cache name, which still includes a site whose unpin is in flight.
  const pinName = pinId ? pinnedSiteName(pinId) : undefined
  const pending = pinId ? isUnpinPending(pinId) : false
  // A row being unpinned leaves the list at once but stays highlighted until
  // cmdk moves on; the button then reads "Unpinning…" instead of vanishing.
  const showUnpin = pinId !== null && (pinName !== undefined || pending)
  // A contextual hint (⌘⌫ unpin) or the ⌘D favourite button replaces the generic nav and close chunks.
  const contextual = showUnpin || !!pageHref
  return (
    <div ref={rootRef} className="flex items-center justify-between gap-2 px-3 py-2 text-xs text-gray-500 border-t border-gray-100 bg-gray-50">
      {/* One line: each chunk (kbd + its word) is unbreakable, and the generic
          nav / close chunks make room when a contextual hint shows. Chunks that name a KEY
          (nav, open, close, unpin chord) hide on touch-only phones; the  and scope-word
          chunks are typed text and stay. */}
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {!contextual && (
          <span className={`whitespace-nowrap ${TOUCH_HIDDEN}`}>
            <kbd className="px-1.5 py-0.5 bg-white rounded border border-gray-200">↑↓</kbd> nav
          </span>
        )}
        <span className={`whitespace-nowrap ${TOUCH_HIDDEN}`}>
          <kbd className="px-1.5 py-0.5 bg-white rounded border border-gray-200">↵</kbd> open
        </span>
        {!contextual && (
          <span className={`whitespace-nowrap ${TOUCH_HIDDEN}`}>
            <kbd className="px-1.5 py-0.5 bg-white rounded border border-gray-200">esc</kbd> close
          </span>
        )}
        <span className="whitespace-nowrap">
          <kbd className="px-1.5 py-0.5 bg-white rounded border border-gray-200">&gt;</kbd> {entitySearch ? 'commands' : 'actions'}
        </span>
        {scopeWords.length > 0 && (
          <span className="whitespace-nowrap">
            <kbd className="px-1.5 py-0.5 bg-white rounded border border-gray-200">{scopeWords.join(' / ')}</kbd> + site
          </span>
        )}
        {showUnpin && (
          <span className={`whitespace-nowrap ${TOUCH_HIDDEN}`}>
            <kbd className="px-1.5 py-0.5 bg-white rounded border border-gray-200" title={apple ? 'Command plus Backspace' : 'Control plus Backspace'}>{formatModChord(mod, '⌫')}</kbd> unpin
          </span>
        )}
      </span>
      {showUnpin && pinId && (
        // The keyboard-reachable unpin control. It lives here, outside the
        // listbox, because an option may not contain a control (see CmdKItem).
        <button
          type="button"
          disabled={pending}
          // cmdk's root onKeyDown preventDefaults Enter and selects the highlighted
          // row (opening it) wherever the key was pressed inside <Command>. Keep
          // Enter/Space to the button: stopPropagation only, so the native click lands.
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') e.stopPropagation() }}
          className={`${TAP_MD} shrink-0 rounded border border-gray-200 bg-white px-2 py-1 text-gray-700 hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-60`}
          onClick={(e) => {
            const input = e.currentTarget.closest('[cmdk-root]')?.querySelector<HTMLInputElement>('[cmdk-input]')
            void unpinSite(pinId)
            // The button disappears with the row; keep the keyboard in the palette.
            input?.focus()
          }}
        >
          {pending ? (pinName ? `Unpinning ${pinName}…` : 'Unpinning…') : `Unpin ${pinName}`}
        </button>
      )}
      {pageHref && fav && (
        // Same reasons as the unpin button: the keyboard-reachable control lives
        // outside the listbox, and keeps Enter/Space to itself.
        <button
          type="button"
          // Names the page it acts on, like the Unpin button names its site.
          aria-label={`${fav.isPinned(pageHref) ? 'Remove' : 'Add'} ${pageLabel ?? 'this page'} ${fav.isPinned(pageHref) ? 'from' : 'to'} favourites`}
          aria-keyshortcuts="Meta+D Control+D"
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') e.stopPropagation() }}
          className={`${TAP_MD} inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded border border-gray-200 bg-white px-2 py-1 text-gray-700 hover:bg-gray-100`}
          onClick={(e) => {
            const input = e.currentTarget.closest('[cmdk-root]')?.querySelector<HTMLInputElement>('[cmdk-input]')
            fav.toggle(pageHref)
            input?.focus()
          }}
        >
          {fav.isPinned(pageHref) ? 'Remove from favourites' : 'Add to favourites'}
          {/* The shortcut lives in the button, not a separate hint chunk: the row is tight. */}
          <kbd aria-hidden="true" className={`px-1.5 py-0.5 bg-white rounded border border-gray-200 ${TOUCH_HIDDEN}`} title={apple ? 'Command plus D' : 'Control plus D'}>{shortcutLabel}</kbd>
        </button>
      )}
    </div>
  )
}
