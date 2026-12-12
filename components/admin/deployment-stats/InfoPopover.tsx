'use client'
// components/admin/deployment-stats/InfoPopover.tsx
//
// A small explanation that opens on a TAP, on mouse HOVER and from the keyboard — the shared
// behaviour behind EstimateValue (the ≈ cells) and every other statistics cell, pill or note that used
// to explain itself only through a `title` (a title/tooltip never opens on a tap, which would leave the
// explanation unreachable on the phones these reports are read from).
//
// The same Radix Popover the CoverageChip and MetricHint use, NOT a Tooltip (the dashboard layout
// mounts no TooltipProvider) and NOT a bare `title`. On top of the tap/keyboard toggle it also opens
// on mouse hover (design: "tap AND hover"):
//   - hover (mouse/pen) opens it, leaving closes it after a short grace so the pointer can travel
//     into the popover to reach its link;
//   - a click while it is hover-open PINS it (otherwise the click that "opens" the popover would
//     close the one hover already opened);
//   - a tap or Enter/Space toggles it, Escape and an outside click close it;
//   - focus: a click/key open moves focus into the panel and a click/key close returns it to the
//     trigger; a hover open never pulls focus and a hover close never moves it.
//
// The caller supplies the trigger (its visible content, class and accessible name) and the panel
// (text paragraphs, an optional note, optional links, or any children). `InfoIconPopover` is the
// ready-made ⓘ button for a cell whose own content is something else (a link, a plain number).

import { useEffect, useRef, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { Info } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'

/** Time the pointer may spend between the trigger and its popover before it closes. */
const HOVER_CLOSE_MS = 150

export type InfoPopoverLink = { href: string; label: string }

export type InfoPopoverProps = {
  /** What the trigger button shows: text, a styled span, an icon. */
  trigger: ReactNode
  /** The trigger's accessible name — say what it explains: "≈6.8, estimated (Total exits) — show how it is made up". */
  label: string
  /** The panel's accessible name: "How this estimate is made up". */
  contentLabel: string
  /** The explanation: a string/node is one paragraph, an array is one paragraph each. */
  text?: ReactNode | ReactNode[]
  /** A quieter extra line under the text (e.g. where the number came from). */
  note?: ReactNode
  /** Links under the text; each is a 44px-on-touch target. */
  links?: InfoPopoverLink[]
  /** Anything else for the panel, rendered after the note and before the links. */
  children?: ReactNode
  /** Classes for the trigger button (look only: underline, colour, display). Tap size and focus ring are built in. */
  triggerClassName?: string
  /** Extra classes for the panel (it is `w-80 space-y-2 p-3 text-xs` by default). */
  contentClassName?: string
  align?: 'start' | 'center' | 'end'
  side?: 'top' | 'right' | 'bottom' | 'left'
}

export function InfoPopover({
  trigger,
  label,
  contentLabel,
  text,
  note,
  links = [],
  children,
  triggerClassName,
  contentClassName,
  align = 'end',
  side,
}: InfoPopoverProps) {
  const [open, setOpen] = useState(false)
  // true once the popover was opened or kept open by a click/tap/key, not by hover alone.
  const pinned = useRef(false)
  // Whether the close that is happening came from a click/key (focus goes back to the trigger) or from hover.
  const returnFocus = useRef(false)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const cancelClose = () => {
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }
  useEffect(() => cancelClose, [])

  // Touch fires pointerenter before the click that follows a tap: letting it open here
  // would turn every tap into "open, then toggle shut".
  const isHover = (e: React.PointerEvent) => e.pointerType !== 'touch'

  const onHoverEnter = (e: React.PointerEvent) => {
    if (!isHover(e)) return
    cancelClose()
    setOpen(true)
  }
  const onHoverLeave = (e: React.PointerEvent) => {
    if (!isHover(e) || pinned.current) return
    cancelClose()
    closeTimer.current = setTimeout(() => {
      returnFocus.current = false
      setOpen(false)
    }, HOVER_CLOSE_MS)
  }

  const onOpenChange = (next: boolean) => {
    cancelClose()
    if (!next) returnFocus.current = pinned.current
    pinned.current = next
    setOpen(next)
  }

  const paragraphs = Array.isArray(text) ? text : text === undefined ? [] : [text]

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={label}
          className={cn(
            'cursor-pointer rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            TAP_MD,
            triggerClassName,
          )}
          onPointerEnter={onHoverEnter}
          onPointerLeave={onHoverLeave}
          onClick={(e) => {
            // Opened by hover so far: this click pins it. Radix would toggle it shut.
            if (open && !pinned.current) {
              e.preventDefault()
              pinned.current = true
            }
          }}
        >
          {trigger}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align={align}
        side={side}
        aria-label={contentLabel}
        className={cn('w-80 space-y-2 p-3 text-xs', contentClassName)}
        onPointerEnter={onHoverEnter}
        onPointerLeave={onHoverLeave}
        // A hover-open must not pull keyboard focus into the popover (or back to the trigger on close).
        onOpenAutoFocus={(e) => {
          if (!pinned.current) e.preventDefault()
        }}
        onCloseAutoFocus={(e) => {
          if (!returnFocus.current) e.preventDefault()
        }}
      >
        {paragraphs.map((p, i) => (
          <p key={i} className="leading-relaxed text-foreground">
            {p}
          </p>
        ))}
        {note && <p className="leading-relaxed text-muted-foreground">{note}</p>}
        {children}
        {links.length > 0 && (
          <ul className="space-y-1">
            {links.map((l) => (
              <li key={l.href}>
                <Link
                  href={l.href}
                  className={cn(
                    'inline-flex items-center font-medium text-link underline underline-offset-2 hover:text-link/80 hover:no-underline',
                    TAP_MD,
                  )}
                >
                  {l.label}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </PopoverContent>
    </Popover>
  )
}

/**
 * The ⓘ variant: an icon-only trigger for a cell whose own content is something else (a link to the
 * month, a plain number). The icon stays small; the hit area is 44px on touch (TAP_ICON_MD).
 * `label` is the accessible name — make it say what the icon explains ("About this figure, Aug 2026").
 */
export function InfoIconPopover({
  className,
  ...props
}: Omit<InfoPopoverProps, 'trigger' | 'triggerClassName'> & { className?: string }) {
  return (
    <InfoPopover
      {...props}
      trigger={<Info className="h-3.5 w-3.5" aria-hidden="true" />}
      triggerClassName={cn(
        'inline-flex shrink-0 items-center justify-center rounded-full text-muted-foreground hover:text-foreground',
        TAP_ICON_MD,
        className,
      )}
    />
  )
}
