// lib/shortcuts/single-key.ts
//
// The ONE guard every bare-key shortcut shares, and the test for which keys the
// "Single-key shortcuts" preference switches off (WCAG 2.1.4 Character Key
// Shortcuts). Pure DOM — no React, no context — so a test that mocks
// components/shortcuts/ShortcutsContext still gets the real guard.
//
// Before this, six surfaces each hand-rolled the same checks (modifiers, typing
// target, open dialog …) and had drifted. The options below name the
// differences that really exist; a surface that passes none gets the strictest
// behaviour.

/** A key typed into a field is text, not a shortcut. */
export function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || !!el.isContentEditable)
}

export type ShortcutGuardOptions = {
  /** Also ignore the key while Shift is held (default false: Shift is allowed,
   *  `?` needs it on most layouts). */
  blockShift?: boolean
  /** Ignore keys typed inside an open `[role="menu"]` (default true). */
  ignoreMenus?: boolean
  /** Ignore while a modal is open: `[aria-modal="true"]`, or an open Radix
   *  dialog / alertdialog (default true). Pass false for a surface that itself
   *  lives inside a dialog (e.g. a sheet) or whose own overlay is the modal. */
  ignoreModals?: boolean
  /** With `ignoreModals`: an open modal matching this selector is the surface's
   *  OWN dialog (a sheet's content) and does not block; any other open modal
   *  (a dialog opened over it) still does. */
  ownModalSelector?: string
  /** Ignore a key something else already handled (default true). */
  ignoreDefaultPrevented?: boolean
}

// Radix Dialog / AlertDialog never set aria-modal, so match their open state too.
// A bare role="dialog" (the PWA InstallPrompt banner) is always-on chrome, not a modal.
const OPEN_MODAL_SELECTOR =
  '[aria-modal="true"], [role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]'

/**
 * True when a keydown must NOT trigger a bare-key shortcut: a browser/OS chord
 * (meta / ctrl / alt), a key typed into a field, a key inside an open menu, a
 * modal open over the page, or a key something else already handled.
 */
export function shouldIgnoreShortcutKey(
  e: KeyboardEvent | React.KeyboardEvent,
  opts: ShortcutGuardOptions = {},
): boolean {
  const { blockShift = false, ignoreMenus = true, ignoreModals = true, ignoreDefaultPrevented = true, ownModalSelector } = opts
  if (e.metaKey || e.ctrlKey || e.altKey) return true
  if (blockShift && e.shiftKey) return true
  if (ignoreDefaultPrevented && e.defaultPrevented) return true
  if (isTypingTarget(e.target)) return true
  if (ignoreMenus && (e.target as Element | null)?.closest?.('[role="menu"]')) return true
  if (ignoreModals && typeof document !== 'undefined') {
    for (const m of document.querySelectorAll(OPEN_MODAL_SELECTOR)) {
      if (!ownModalSelector || !m.matches(ownModalSelector)) return true
    }
  }
  return false
}

/**
 * A single printable character (letters, digits, punctuation such as / [ ] ?).
 * Arrows, Enter, Escape, Tab, Home/End, F-keys and the like have multi-character
 * `key` names and are never switched off.
 */
export function isCharacterKey(key: string): boolean {
  return [...key].length === 1
}
