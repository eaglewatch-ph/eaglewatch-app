'use client'

import { useEffect, useId, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'

/**
 * The header's site picker for a supervisor with several sites: tap a name to see only that site, or tick boxes and
 * confirm to see several. The menu is inline, never a portal: the header hides itself when another account uses a
 * shared phone, and a portal would leave the site names on screen.
 */
export default function PortalSitePicker({ id, sites, detId, detName, dets, url, onPick, alignRight }: {
  id: string
  /** The sites offered: the supervisor's own, under the picked client. */
  sites: { id: string; name: string }[]
  detId: string
  /** ?det='s name. It wins over the client, so it can be a site that is not offered. */
  detName?: string
  dets: string
  /** The page and query now: unapplied ticks do not outlive it. */
  url: string
  onPick: (change: Record<string, string | null>) => void
  /** The field is in the right-hand column: the menu, wider than a phone column, opens leftwards. */
  alignRight: boolean
}) {
  const [open, setOpen] = useState(false)
  // Ticks not yet applied; null = the current pick.
  const [draft, setDraft] = useState<{ url: string; ids: string[] } | null>(null)
  if (draft && draft.url !== url) setDraft(null)
  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuId = useId()

  const inDets = new Set(dets.split(','))
  const current = sites.filter((s) => (detId ? s.id === detId : inDets.has(s.id)))
  const ticked = new Set(draft ? draft.ids : current.map((s) => s.id))
  const tickedIds = sites.filter((s) => ticked.has(s.id)).map((s) => s.id)
  const unchanged = tickedIds.join() === current.map((s) => s.id).join()

  const label = detId
    ? detName ?? '— pick one —'
    : current.length === 0 ? `All my sites (${sites.length})`
    : current.length === 1 ? current[0].name
    : `${current.length} of ${sites.length} sites`

  function close() {
    setOpen(false)
    setDraft(null)
  }

  function apply(det: string | null, several: string | null) {
    onPick({ det, dets: several })
    close()
    triggerRef.current?.focus()
  }

  function showTicked() {
    // Every offered site is "no pick": a list frozen into the URL would miss a site assigned later.
    if (tickedIds.length === sites.length) apply(null, null)
    else if (tickedIds.length === 1) apply(tickedIds[0], null)
    else apply(null, tickedIds.join(','))
  }

  function toggle(siteId: string) {
    const next = new Set(ticked)
    if (!next.delete(siteId)) next.add(siteId)
    setDraft({ url, ids: [...next] })
  }

  useEffect(() => {
    if (!open) return
    function onPressOutside(e: MouseEvent) {
      if (!wrapRef.current?.contains(e.target as Node)) close()
    }
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return
      e.preventDefault()
      close()
      triggerRef.current?.focus()
    }
    document.addEventListener('mousedown', onPressOutside)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onPressOutside)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  return (
    <div ref={wrapRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        id={id}
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => (open ? close() : setOpen(true))}
        className={`w-full h-10 rounded-md border border-input bg-white px-3 text-base md:text-sm text-left text-foreground truncate focus:outline-none focus:ring-2 focus:ring-blue-400 ${TAP_MD}`}
      >
        <span className="block truncate">{label}</span>
      </button>

      {open && (
        <div
          id={menuId}
          role="group"
          aria-label="Sites"
          className={`absolute z-30 mt-1 w-64 min-w-full overflow-hidden rounded-lg border bg-white text-foreground shadow-lg ${alignRight ? 'right-0' : 'left-0'}`}
        >
          <button
            type="button"
            onClick={() => apply(null, null)}
            className={`flex w-full items-center border-b px-3 py-2 text-left text-sm hover:bg-muted ${TAP_MD}`}
          >
            All my sites
          </button>
          <ul className="max-h-72 overflow-y-auto">
            {sites.map((s) => (
              <li key={s.id} className="flex items-center gap-2 px-1">
                <label className={`flex shrink-0 cursor-pointer items-center justify-center md:px-2 ${TAP_ICON_MD}`}>
                  <Checkbox aria-label={`Include ${s.name}`} checked={ticked.has(s.id)} onCheckedChange={() => toggle(s.id)} />
                </label>
                <button
                  type="button"
                  onClick={() => apply(s.id, null)}
                  className={`min-w-0 flex-1 break-words py-2 pr-2 text-left text-sm hover:bg-muted ${TAP_MD}`}
                >
                  {s.name}
                </button>
              </li>
            ))}
          </ul>
          <div className="border-t p-2">
            <Button
              type="button"
              size="sm"
              disabled={tickedIds.length === 0 || unchanged}
              onClick={showTicked}
              className={`w-full ${TAP_MD}`}
            >
              {tickedIds.length === 0 ? 'Show sites' : `Show ${tickedIds.length} ${tickedIds.length === 1 ? 'site' : 'sites'}`}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
