'use client'

import { useCallback, useEffect, useRef, type RefObject } from 'react'

/** Longest the print waits for images to load before printing anyway. */
export const AUTO_PRINT_IMAGE_WAIT_CAP_MS = 10_000

/**
 * Opens the browser print dialog once, after every image inside `rootRef` has loaded (or errored).
 *
 * Printing on mount prints a blank letterhead, so this waits for the images, not a fixed delay. It is capped, so one
 * image that never settles cannot block the dialog forever, and `loading="lazy"` images are made eager first (a print
 * window never scrolls, so they would otherwise never load). Fires at most once per time `enabled` turns true;
 * unmounting (or `enabled` turning false) before it fires cancels it. `onPrinted` runs right after `window.print()`
 * (e.g. to strip a `?print=1` param); it is read through a ref, so a new callback identity never re-arms the effect.
 *
 * A print the user starts themselves (the toolbar tip advertises ⌘/Ctrl+P) is caught through `beforeprint` and consumed the
 * same way, so the pending auto-print never opens a second dialog behind it.
 *
 * Returns `printNow()` for a manual Print button. While an auto-print is armed it consumes it (so a later image load or
 * the cap cannot open a second dialog after the user's own) and runs `onPrinted`; otherwise it only prints.
 *
 * Same wait as `BatchPrintView`'s, kept separate on purpose so that view is untouched.
 */
export function useAutoPrint(
  rootRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  onPrinted?: () => void,
): () => void {
  const onPrintedRef = useRef(onPrinted)
  useEffect(() => {
    onPrintedRef.current = onPrinted
  })
  // Shared with the effect so a manual print can consume the pending auto-print (the effect's own flag is private).
  const armedRef = useRef(false)

  const printNow = useCallback(() => {
    const wasArmed = armedRef.current
    armedRef.current = false
    window.print()
    if (wasArmed) onPrintedRef.current?.()
  }, [])

  useEffect(() => {
    if (!enabled) return
    const imgs = Array.from(rootRef.current?.querySelectorAll('img') ?? [])
    let printed = false
    armedRef.current = true
    const cleanups: (() => void)[] = []
    // Idempotent: our own window.print() clears `armedRef` first, so the beforeprint it fires lands here as a no-op.
    const onBeforePrint = () => {
      if (!armedRef.current) return
      armedRef.current = false
      printed = true
      onPrintedRef.current?.()
    }
    window.addEventListener('beforeprint', onBeforePrint)
    cleanups.push(() => window.removeEventListener('beforeprint', onBeforePrint))
    const printOnce = () => {
      if (printed || !armedRef.current) return
      printed = true
      armedRef.current = false
      window.print()
      onPrintedRef.current?.()
    }
    let pending = 0
    const settled = () => {
      pending -= 1
      if (pending === 0) printOnce()
    }
    for (const img of imgs) {
      img.loading = 'eager'
      if (img.complete) continue
      pending += 1
      let done = false
      const once = () => {
        if (done) return
        done = true
        settled()
      }
      img.addEventListener('load', once)
      img.addEventListener('error', once)
      cleanups.push(() => {
        img.removeEventListener('load', once)
        img.removeEventListener('error', once)
      })
    }
    const cap = setTimeout(printOnce, AUTO_PRINT_IMAGE_WAIT_CAP_MS)
    if (pending === 0) printOnce()
    return () => {
      printed = true
      armedRef.current = false // a late load/cap after unmount (or after `enabled` flips off) must not open the dialog
      clearTimeout(cap)
      cleanups.forEach((c) => c())
    }
  }, [rootRef, enabled])

  return printNow
}
