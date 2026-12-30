// Keeps a section tab strip's current tab in view on a narrow screen: the strip scrolls sideways, and a tab past the right edge was not visible on
// arrival. Put the ref on the scrolling element (it must be `relative`); the current tab is its `[aria-current="page"]` link.
'use client'

import { useEffect, useRef } from 'react'

export function useActiveTabInView(activeHref: string | undefined) {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const strip = ref.current
    if (!strip) return
    let left = strip.scrollLeft
    // Only the strip's own scroll position: scrollIntoView can move the page too.
    const centre = () => {
      const tab = strip.querySelector<HTMLElement>('[aria-current="page"]')
      // A wider strip (a phone turned) makes the browser pull the position back to the new end: that is not the person scrolling.
      const end = strip.scrollWidth - strip.clientWidth
      const clamped = end < left && Math.abs(strip.scrollLeft - end) <= 1
      // The person has scrolled the strip since: leave it where they put it.
      if (!tab || (strip.scrollLeft !== left && !clamped)) return
      strip.scrollLeft = tab.offsetLeft - (strip.clientWidth - tab.offsetWidth) / 2
      left = strip.scrollLeft
    }
    centre()
    if (typeof ResizeObserver === 'undefined') return
    // A count badge loads after the first paint and widens its tab, pushing the ones after it along; turning the phone resizes the strip itself.
    const observer = new ResizeObserver(centre)
    observer.observe(strip)
    strip.querySelectorAll('a').forEach((a) => observer.observe(a))
    return () => observer.disconnect()
  }, [activeHref])

  return ref
}
