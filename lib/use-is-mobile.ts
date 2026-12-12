'use client'

// Shared "is this a phone-width viewport?" signal. Mirrors the 767px breakpoint
// idiom already used in lib/use-table-view.ts and the Launchpad. SSR-safe: starts
// `false` and updates after mount; consumers that only mount client-side
// (e.g. a dynamic(ssr:false) map) effectively read the real value on first paint.
import { useEffect, useState } from 'react'

const MOBILE_QUERY = '(max-width: 767px)' // Tailwind `md` is 768px

export function useIsMobile(): boolean {
  const [isMobile, setIsMobile] = useState(false)
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return
    const mql = window.matchMedia(MOBILE_QUERY)
    const update = () => setIsMobile(mql.matches)
    update()
    mql.addEventListener('change', update)
    return () => mql.removeEventListener('change', update)
  }, [])
  return isMobile
}
