'use client'

import { useEffect, useRef } from 'react'
import { isTypingTarget } from '@/lib/shortcuts/single-key'

export const FOLD_SHORTCUT = 'Alt Shift C'

/** ⌥⇧C / Alt+Shift+C. Matched on `code`: Option rewrites `key` on macOS. */
export function isFoldShortcut(e: KeyboardEvent): boolean {
  return e.code === 'KeyC' && e.altKey && e.shiftKey && !e.metaKey && !e.ctrlKey
}

/** Global fold shortcut. Ignored while typing, on key repeat, and while any
 *  dialog (Cmd-K, shortcut help, a sheet) is open. */
export function useFoldShortcut(fold: () => void, enabled: boolean) {
  const ref = useRef(fold)
  ref.current = fold
  useEffect(() => {
    if (!enabled) return
    function onKey(e: KeyboardEvent) {
      if (!isFoldShortcut(e) || e.repeat || isTypingTarget(e.target)) return
      // Open modal dialogs only: always-mounted non-modal ones (the PWA install banner) must not disable the key.
      if (document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [aria-modal="true"]')) return
      e.preventDefault()
      ref.current()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [enabled])
}
