// lib/ui/use-remembered-page-size.ts
'use client'

import { useEffect, useRef } from 'react'

/**
 * Is `saved` an acceptable page size to restore/persist? Either a member of
 * the caller's explicit `options` allowlist, or — when no allowlist is
 * given (the original 2 call sites predate the allowlist param) — any
 * positive integer. Guards against a stale/tampered localStorage value
 * silently applying an invalid page size.
 */
export function isValidPageSize(saved: number, options?: readonly number[]): boolean {
  if (options) return options.includes(saved)
  return Number.isInteger(saved) && saved > 0
}

/**
 * Remember a list's page-size across visits. On first mount, if the URL has no
 * explicit size, restore the saved size (via onRestore — typically a URL push).
 * Whenever the URL carries an explicit size, persist it. SSR-safe: all access is
 * inside effects, so server + first client render agree.
 *
 * `opts.enabled` (default true) lets a shared component gate the feature
 * per-caller — a caller that passes `enabled: false` never touches
 * localStorage (used by components rendered by many pages, only some of
 * which opt in). `opts.options`, when given, clamps a restored value to that
 * exact allowlist instead of the looser "any positive integer" check.
 */
export function useRememberedPageSize(
  storageKey: string,
  urlHasSize: boolean,
  currentSize: number,
  onRestore: (n: number) => void,
  opts?: { enabled?: boolean; options?: readonly number[] },
): void {
  const enabled = opts?.enabled ?? true
  const options = opts?.options
  const restored = useRef(false)
  useEffect(() => {
    if (!enabled || restored.current) return
    restored.current = true
    if (urlHasSize) return
    try {
      const saved = Number(localStorage.getItem(storageKey))
      if (isValidPageSize(saved, options) && saved !== currentSize) onRestore(saved)
    } catch {
      /* localStorage unavailable */
    }
    // run once on mount (per `enabled` turning on — a static config value in
    // every current caller, so this never re-fires in practice)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled])

  useEffect(() => {
    if (!enabled || !urlHasSize) return
    try { localStorage.setItem(storageKey, String(currentSize)) } catch { /* quota / private mode */ }
  }, [enabled, storageKey, urlHasSize, currentSize])
}
