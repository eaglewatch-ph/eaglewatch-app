'use client'
// Which modifier key to PRINT in a shortcut hint: ⌘ on Apple devices, Ctrl elsewhere (⌘K / Ctrl+K, ⌘D / Ctrl+D,
// ⌘⌫ / Ctrl+⌫). The key handlers already accept both (metaKey || ctrlKey); this is only about the label. This is
// the single home for it — nothing else should read navigator to decide which glyph to show.
//
// Hydration (#418 is a known production problem): the server cannot see the device, so the server render AND the
// first client render both print 'Ctrl' — most of this app's users are on Windows or Android. An Apple device swaps
// to ⌘ right after hydration: useSyncExternalStore takes getServerSnapshot during hydration, then re-renders with
// the real client snapshot, with no mismatch. Anything platform-dependent must go through these hooks, never read
// navigator in render.
//
// Touch-only phones are the other device fact: a keyboard-hint chip (↑↓ nav, ↵ open, esc close, ⌘D, ⌘⌫) is noise
// on a screen that has no such keys. TOUCH_HIDDEN is the single source of truth — a CSS-only class (the
// `@media (hover: none) and (pointer: coarse)` query), so nothing flips after hydration and there is no JS to
// mismatch. Put it on the hint ELEMENT, never on the control it describes: the button stays tappable. A touch
// device that also has a mouse or trackpad (iPad with a keyboard, a hybrid laptop) reports a fine primary pointer
// or hover and keeps the hints.
//
// The placeholder TEXT cannot be switched by CSS, so useIsNarrowViewport is the JS twin: same useSyncExternalStore
// shape, server snapshot = the wide (desktop) wording, so hydration agrees and a phone re-renders once after it.

import { useSyncExternalStore } from 'react'

const APPLE = /Mac|iPhone|iPad|iPod/i

type NavLike = { userAgentData?: { platform?: string }; platform?: string; userAgent?: string }

export type ModKey = '⌘' | 'Ctrl'

/** Pure detector (exported for tests). Prefers `userAgentData.platform`, then `navigator.platform`, then the
 *  user agent. A missing or throwing navigator reads as "not Apple". */
export function isApplePlatform(nav?: () => NavLike | undefined): boolean {
  try {
    const n = nav ? nav() : (typeof navigator === 'undefined' ? undefined : (navigator as NavLike))
    if (!n) return false
    const p = n.userAgentData?.platform || n.platform || n.userAgent || ''
    return APPLE.test(p)
  } catch {
    return false
  }
}

const SERVER_SNAPSHOT: ModKey = 'Ctrl'
const subscribe = () => () => {}
const read = (): ModKey => (isApplePlatform() ? '⌘' : 'Ctrl')

/** '⌘' on macOS / iOS, 'Ctrl' elsewhere. 'Ctrl' on the server and for the first hydration render. */
export function usePlatformModKey(): ModKey {
  return useSyncExternalStore<ModKey>(subscribe, read, () => SERVER_SNAPSHOT)
}

/** The modifier plus a key as printed on this device: '⌘K' on Apple, 'Ctrl+K' elsewhere. */
export function formatModChord(mod: ModKey, key: string): string {
  return mod === '⌘' ? `⌘${key}` : `${mod}+${key}`
}

/** True on macOS / iOS. `false` on the server and for the first hydration render. */
export function useIsApplePlatform(): boolean {
  return usePlatformModKey() === '⌘'
}

/** Hide a keyboard-hint element on a touch-only device (no hover, coarse pointer). CSS only: it is the same on the
 *  server and the client, so there is no hydration step. Tailwind scans this file, so the literal below is emitted. */
export const TOUCH_HIDDEN = '[@media(hover:none)_and_(pointer:coarse)]:hidden'

/** Below this width (30rem) the palette's long placeholder no longer fits beside the search icon and the close button. */
export const NARROW_VIEWPORT_QUERY = '(max-width: 479.98px)'

const subscribeNarrow = (notify: () => void) => {
  const mq = typeof window === 'undefined' || !window.matchMedia ? null : window.matchMedia(NARROW_VIEWPORT_QUERY)
  mq?.addEventListener('change', notify)
  return () => mq?.removeEventListener('change', notify)
}
const readNarrow = () => (typeof window === 'undefined' || !window.matchMedia ? false : window.matchMedia(NARROW_VIEWPORT_QUERY).matches)

/** True on a narrow (phone-width) viewport. false on the server and for the first hydration render. */
export function useIsNarrowViewport(): boolean {
  return useSyncExternalStore<boolean>(subscribeNarrow, readNarrow, () => false)
}

/** The favourite shortcut as the hint spells it: `⌘D` or `Ctrl+D`. */
export function useFavouriteShortcutLabel(): string {
  return formatModChord(usePlatformModKey(), 'D')
}
