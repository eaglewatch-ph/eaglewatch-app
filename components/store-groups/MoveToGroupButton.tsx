'use client'

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useTransition } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { moveStoreGroupBranch } from '@/lib/store-groups/actions'
import { formatGroupLabel, formatGroupPill } from '@/lib/store-groups/label'
import type { MoveMode, MoveTarget } from '@/lib/store-groups/types'
import { ACTION_FAILED_MESSAGE, rethrowIfRedirect } from './action-failure'

type Props = {
  detachmentId: string
  currentGroup: number | null
  /** Own-SA groups only (spec D2) — ManpowerSa.targets. */
  targets: MoveTarget[]
  triggerLabel: 'Assign' | 'Move'
  title: string
}

const GUTTER = 16          // px kept clear of the viewport edge
const POPOVER_WIDTH = 240  // w-60
const POPOVER_GAP = 4
const POPOVER_ESTIMATE = 168   // height guess for the very first frame; replaced by the measured height

type Coords = { left: number; width: number; maxHeight: number; top?: number; bottom?: number }

type MoveInput = { detachmentId: string; mode: MoveMode; anchorId?: string; seenMembers?: string[] }

export default function MoveToGroupButton({ detachmentId, currentGroup, targets, triggerLabel, title }: Props) {
  const safeRefresh = useSafeRefresh()
  const [open, setOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [status, setStatus] = useState('')
  // `pending` tracks OUR write only (not useTransition().isPending): a refresh started inside
  // the transition is entangled with it, which would keep every option disabled after a reopen until
  // the refreshed page painted. The transition stays so a rethrown redirect reaches the error boundary.
  const [pending, setPending] = useState(false)
  const [, startTransition] = useTransition()
  const inFlight = useRef(false)   // synchronous double-click guard (state lags a tick)
  const [coords, setCoords] = useState<Coords | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popRef = useRef<HTMLDivElement>(null)

  // The popover renders in a body portal with fixed positioning (StatusInlineSelect / EmployeeCombo
  // pattern) so the overflow-auto table cards and overflow-hidden mobile cards cannot clip it and the
  // next row's button cannot paint over it. It opens below the trigger, flips above when the room
  // below is short, and is clamped into the viewport with a 16px gutter (a 240px popover on a 375px phone).
  const reposition = useCallback(() => {
    const el = triggerRef.current
    if (!el) return
    const r = el.getBoundingClientRect()
    const width = Math.min(POPOVER_WIDTH, window.innerWidth - 2 * GUTTER)
    const left = Math.max(GUTTER, Math.min(r.left, window.innerWidth - GUTTER - width))
    // The content's own height, not the capped box's: a cap from one side must not steer the next choice of side.
    const height = popRef.current?.scrollHeight || POPOVER_ESTIMATE
    const spaceBelow = window.innerHeight - r.bottom
    const spaceAbove = r.top
    const openUp = spaceBelow < height + POPOVER_GAP + GUTTER && spaceAbove > spaceBelow
    // Never taller than the free space on the chosen side; a longer list of groups scrolls inside.
    const maxHeight = Math.max(0, (openUp ? spaceAbove : spaceBelow) - POPOVER_GAP - GUTTER)
    setCoords(openUp
      ? { left, width, maxHeight, bottom: window.innerHeight - r.top + POPOVER_GAP }
      : { left, width, maxHeight, top: r.bottom + POPOVER_GAP })
  }, [])

  // Back to the trigger, unless the focus has already moved on (a click elsewhere keeps what it clicked).
  const refocus = useCallback(() => {
    const at = document.activeElement
    if (!at || at === document.body || popRef.current?.contains(at)) triggerRef.current?.focus({ preventScroll: true })
  }, [])

  // Close on outside click / Escape; the popover is portalled, so a click is "inside" when it lands
  // in the trigger OR the popover. Reposition on scroll (capture, so scrolling table cards counts) and resize.
  useEffect(() => {
    if (!open) return
    const close = () => { setOpen(false); setError(null) }
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node
      if (triggerRef.current?.contains(t) || popRef.current?.contains(t)) return
      close()
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { refocus(); close() } }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    window.addEventListener('scroll', reposition, true)
    window.addEventListener('resize', reposition)
    return () => {
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', reposition, true)
      window.removeEventListener('resize', reposition)
    }
  }, [open, reposition, refocus])

  // Once mounted (and whenever its content changes) re-place using the MEASURED height, before paint.
  useLayoutEffect(() => {
    if (open) reposition()
  }, [open, reposition, error, targets.length])

  // The portal sits at the end of <body>, a long way from the trigger for a keyboard: the first choice takes the focus,
  // once the panel is placed. Until then it is see-through, not `visibility: hidden`: the buttons' own CSS transition would
  // hold that value for a moment longer, and a hidden button refuses the focus.
  const placed = open && coords !== null
  useEffect(() => {
    if (placed) popRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true })
  }, [placed])

  const run = (input: MoveInput) => {
    if (inFlight.current) return
    inFlight.current = true
    setPending(true)
    setError(null)
    startTransition(async () => {
      let reread = false
      try {
        const res = await moveStoreGroupBranch(input)
        if ('error' in res) { setError(res.error); return }
        refocus()
        setOpen(false)
        setStatus(res.data.storeGroup == null ? 'Removed from group' : `Moved to ${formatGroupLabel(res.data.storeGroup, res.data.name)}`)
        reread = true
      } catch (e) {
        // Controller ruling: a rejected action (role refusal throws) is a failure, not a hang.
        rethrowIfRedirect(e)
        addBreadcrumbLazy('action.rejected', 'move-to-group:move')
        setError(actionFailureText(e, ACTION_FAILED_MESSAGE))
        // The move may have landed with only the response lost: re-read. Not when signed out (that GET would leave the page).
        reread = !isSignedOutRejection(e)
      } finally {
        inFlight.current = false
        setPending(false)
        if (reread) void safeRefresh()   // after the write is released, so it can never hold the options disabled
      }
    })
  }

  return (
    // `relative` holds the sr-only status below: without it the label is placed against the page and stretches the document.
    <span className="relative inline-block">
      <Button
        ref={triggerRef}
        type="button"
        variant="outline"
        size="xs"
        onClick={() => { setError(null); setOpen((v) => !v) }}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={title}
        className={TAP_MD}
      >
        {triggerLabel}
      </Button>
      <span role="status" aria-live="polite" className="sr-only">{status}</span>
      {open && typeof document !== 'undefined' ? createPortal(
        <div
          ref={popRef}
          role="dialog"
          aria-label={title}
          style={{ position: 'fixed', left: coords?.left ?? GUTTER, width: coords?.width ?? POPOVER_WIDTH, top: coords?.top, bottom: coords?.bottom, maxHeight: coords?.maxHeight, opacity: coords ? 1 : 0 }}
          // While the error covers the bottom edge, a choice scrolled to by the keyboard stops above it: three lines of it, its padding and the focus ring.
          className={cn('z-50 space-y-2 overflow-y-auto rounded-xl border bg-popover p-2 text-popover-foreground shadow-md', error && 'scroll-pb-16')}
        >
          {targets.length > 0 ? (
            <div className="flex flex-wrap gap-1">
              {targets.map((t) => {
                const isCurrent = t.storeGroup === currentGroup
                return (
                  <Button
                    key={t.storeGroup}
                    type="button"
                    variant={isCurrent ? 'default' : 'outline'}
                    size="sm"
                    disabled={pending || isCurrent}
                    aria-current={isCurrent ? 'true' : undefined}
                    onClick={() => run({ detachmentId, mode: 'join', anchorId: t.anchorId, seenMembers: t.memberIds })}
                    className={cn(TAP_MD, 'h-auto max-w-full whitespace-normal break-words rounded-full py-1 text-xs')}
                  >
                    {formatGroupPill(t.storeGroup, t.name)}
                  </Button>
                )
              })}
            </div>
          ) : null}
          <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => run({ detachmentId, mode: 'new' })}
            className={cn(TAP_MD, 'w-full border-dashed text-xs')}>
            + New group
          </Button>
          {currentGroup != null ? (
            <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => run({ detachmentId, mode: 'remove' })}
              className={cn(TAP_MD, 'w-full text-xs text-danger-fg')}>
              Remove from group
            </Button>
          ) : null}
          {/* Stays at the bottom edge while a long menu scrolls, so the reason shows wherever the tapped choice is. */}
          {error ? <p role="alert" className="sticky -bottom-2 -mx-2 -mb-2 bg-popover px-2 pb-2 pt-1 text-xs text-danger-fg">{error}</p> : null}
        </div>,
        document.body,
      ) : null}
    </span>
  )
}
