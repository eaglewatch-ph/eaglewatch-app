'use client'

import { useEffect, useState } from 'react'
import { cn } from '@/lib/utils'

/**
 * Screen-only hint for the dedicated print pages, shown ONLY inside the
 * installed Eaglewatch app window (the PWA, `display: "standalone"` in
 * app/manifest.ts). In that window Chrome opens "Open supported links" targets
 * inside the app instead of a browser tab, so print links look like they
 * navigate away. That is a per-user Chrome setting, not something the page can
 * change, so we tell the user where to turn it off. In a normal tab the tip
 * would be noise, hence the display-mode gate.
 *
 * The display mode is read in an effect (and kept live via the `change`
 * event), never during render: the server cannot know it, and a render-time
 * read would differ from the server pass (hydration error #418). Until mount it
 * renders nothing. `print:hidden` keeps it off paper even if a toolbar's own
 * print rule is missing.
 */
export default function AppWindowPrintTip({ className }: { className?: string }) {
  const [standalone, setStandalone] = useState(false)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const mql = window.matchMedia('(display-mode: standalone)')
    setStandalone(mql.matches)
    const onChange = (e: MediaQueryListEvent) => setStandalone(e.matches)
    mql.addEventListener('change', onChange)
    return () => mql.removeEventListener('change', onChange)
  }, [])

  if (!standalone) return null
  return (
    <span data-testid="app-window-print-tip" className={cn('text-xs text-gray-500 print:hidden', className)}>
      Tip: if print pages open in this app window, open the app&apos;s settings in Chrome and turn off &quot;Open supported links&quot;.
    </span>
  )
}
