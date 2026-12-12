'use client'
// Scrolls to + ring-flashes a website-lead row/card when the inbox is
// deep-linked with ?row=<id> (in-app bell + alert-email deep-links). Mirrors
// app/dashboard/supervisors-portal/roster/GuardRequestHighlighter.tsx, adapted
// to the queue shell's data-row-focus attribute (desktop <tr> + mobile card both
// render; pick whichever has a layout box). Best-effort: a paginated-out or
// collapsed row is a no-op.
import { useEffect } from 'react'
import { useSearchParams } from 'next/navigation'

export default function WebsiteLeadHighlighter() {
  const rowId = useSearchParams().get('row')
  useEffect(() => {
    if (!rowId) return
    const els = Array.from(
      document.querySelectorAll<HTMLElement>(`[data-row-focus="${CSS.escape(rowId)}"]`),
    )
    const el = els.find((c) => c.getClientRects().length > 0) ?? els[0]
    if (!el) return
    const raf = requestAnimationFrame(() => {
      el.scrollIntoView({ block: 'center', behavior: 'smooth' })
      el.classList.add('ring-2', 'ring-blue-500', 'ring-offset-2', 'rounded-md', 'transition')
      window.setTimeout(() => el.classList.remove('ring-2', 'ring-blue-500', 'ring-offset-2'), 3500)
    })
    return () => cancelAnimationFrame(raf)
  }, [rowId])
  return null
}
