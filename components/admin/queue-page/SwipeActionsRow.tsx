'use client'

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  clampOffset,
  resolveAxisLock,
  revealWidth,
  snapTarget,
  SWIPE_BTN_WIDTH,
  type SwipeAxis,
} from '@/lib/queue-page/swipe-machine'
import { ACTION_BUTTON_TONES } from './tokens'
import type { SwipeAction } from './types'

const HINT_SEEN_KEY = 'ew-swipe-hint-seen'
const PEEK_MS = 400
const ANIM_MS = 200

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

// ── One-open-at-a-time + first-use peek-hint coordination ─────────────────
type SwipeRowCtx = {
  openId: string | null
  open: (id: string) => void
  close: () => void
  /** First caller (after mount) gets the peek hint: once ever, localStorage-
   *  gated, suppressed under reduced-motion. Returns true if granted. */
  claimHint: () => boolean
}
const SwipeRowContext = createContext<SwipeRowCtx | null>(null)

export function SwipeRowProvider({ children }: { children: ReactNode }) {
  const [openId, setOpenId] = useState<string | null>(null)
  const hintClaimed = useRef(false)

  const open = useCallback((id: string) => setOpenId(id), [])
  const close = useCallback(() => setOpenId(null), [])

  // Scroll closes any open row (spec §2.1).
  useEffect(() => {
    if (openId == null) return
    const onScroll = () => setOpenId(null)
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [openId])

  const claimHint = useCallback((): boolean => {
    if (hintClaimed.current) return false
    if (typeof window === 'undefined') return false
    if (prefersReducedMotion()) return false
    try {
      if (window.localStorage.getItem(HINT_SEEN_KEY)) return false
      window.localStorage.setItem(HINT_SEEN_KEY, '1')
    } catch {
      /* private mode — allow the hint once this session */
    }
    hintClaimed.current = true
    return true
  }, [])

  return (
    <SwipeRowContext.Provider value={{ openId, open, close, claimHint }}>
      {children}
    </SwipeRowContext.Provider>
  )
}

export type SwipeActionsRowProps = {
  rowId: string
  actions: SwipeAction[]
  /** Called when a revealed button is tapped. The parent decides what to do
   *  (queue shell → dispatchSwipe; notification cards → mark read). */
  onAction: (action: SwipeAction) => void
  /** Disable the gesture (e.g. while the row is syncing). */
  disabled?: boolean
  /** Hint eligibility — only the first row of a list should request the peek. */
  isFirst?: boolean
  children: ReactNode
}

export function SwipeActionsRow({
  rowId,
  actions,
  onAction,
  disabled,
  isFirst,
  children,
}: SwipeActionsRowProps) {
  const ctx = useContext(SwipeRowContext)
  const [enabled, setEnabled] = useState(false) // touch-capable, set after mount
  const [offset, setOffset] = useState(0)
  const [animating, setAnimating] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)

  // Live gesture state kept in a ref so move events don't thrash React state
  // beyond the single setOffset that drives the transform.
  const g = useRef<{ startX: number; startY: number; base: number; axis: SwipeAxis | null; dragged: boolean }>(
    { startX: 0, startY: 0, base: 0, axis: null, dragged: false },
  )

  const width = revealWidth(actions.length)
  const open = ctx ? ctx.openId === rowId : false
  const active = enabled && actions.length > 0 && !disabled

  // Touch capability after mount (SSR-safe, touch-only enhancement). Enable
  // when EITHER signal is present: touch events exist OR the primary pointer is
  // coarse. A mouse-only desktop has neither → disabled → passthrough (spec:
  // mouse/desktop unaffected). The OR (not AND) covers hybrid touch laptops and
  // headless touch emulation that expose `ontouchstart` without `pointer:coarse`.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const coarse =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(pointer: coarse)').matches
    setEnabled('ontouchstart' in window || coarse)
  }, [])

  // Reflect open/closed (set by this or another row) into the visual offset.
  useEffect(() => {
    if (prefersReducedMotion()) {
      setAnimating(false)
      setOffset(open ? -width : 0)
      return
    }
    setAnimating(true)
    setOffset(open ? -width : 0)
    const t = setTimeout(() => setAnimating(false), ANIM_MS)
    return () => clearTimeout(t)
  }, [open, width])

  // First-use peek hint: the first eligible row briefly reveals then closes.
  useEffect(() => {
    if (!active || !isFirst || !ctx) return
    if (!ctx.claimHint()) return
    setAnimating(true)
    setOffset(-width)
    const t1 = setTimeout(() => {
      setAnimating(true)
      setOffset(0)
    }, PEEK_MS)
    const t2 = setTimeout(() => setAnimating(false), PEEK_MS + ANIM_MS)
    return () => {
      clearTimeout(t1)
      clearTimeout(t2)
    }
    // Run once after the row becomes active.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active])

  // Non-passive touchmove so we can preventDefault during a locked horizontal
  // drag (React's synthetic onTouchMove is passive). Only attached when active.
  useEffect(() => {
    const el = cardRef.current
    if (!el || !active) return

    const onTouchMove = (e: TouchEvent) => {
      const t = e.touches[0]
      if (!t) return
      const dx = t.clientX - g.current.startX
      const dy = t.clientY - g.current.startY
      if (g.current.axis == null) g.current.axis = resolveAxisLock(dx, dy)
      if (g.current.axis !== 'horizontal') return // vertical / undecided → let scroll win
      e.preventDefault() // claim the gesture; stop the page from scrolling
      g.current.dragged = true
      setOffset(clampOffset(g.current.base + dx, width))
    }

    el.addEventListener('touchmove', onTouchMove, { passive: false })
    return () => el.removeEventListener('touchmove', onTouchMove)
  }, [active, width])

  function onTouchStart(e: React.TouchEvent) {
    if (!active) return
    const t = e.touches[0]
    g.current = {
      startX: t.clientX,
      startY: t.clientY,
      base: open ? -width : 0,
      axis: null,
      dragged: false,
    }
    setAnimating(false) // follow the finger 1:1, no transition while dragging
  }

  function onTouchEnd() {
    if (!active || g.current.axis !== 'horizontal') return
    const target = snapTarget(offset, width)
    if (!prefersReducedMotion()) setAnimating(true)
    if (target === 'open') ctx?.open(rowId)
    else ctx?.close()
    // If no provider, fall back to local visual state.
    if (!ctx) setOffset(target === 'open' ? -width : 0)
  }

  function commit(a: SwipeAction) {
    if (!prefersReducedMotion()) {
      const nav = typeof navigator !== 'undefined' ? navigator : undefined
      if (nav && typeof nav.vibrate === 'function') {
        try {
          nav.vibrate(10)
        } catch {
          /* best-effort */
        }
      }
    }
    ctx?.close()
    if (!ctx) setOffset(0)
    onAction(a)
  }

  // Passthrough when the gesture can't run (no actions / desktop / disabled).
  if (!active && offset === 0) {
    return <>{children}</>
  }

  return (
    <div ref={rootRef} data-testid="swipe-row" className="relative overflow-hidden rounded-lg">
      {/* Reveal panel — trailing (right) edge, behind the card. */}
      {actions.length > 0 && (
        <div data-testid="swipe-row-actions" className="absolute inset-y-0 right-0 flex" aria-hidden={!open}>
          {actions.map((a) => (
            <button
              key={a.id}
              type="button"
              tabIndex={open ? 0 : -1}
              onClick={() => commit(a)}
              style={{ width: SWIPE_BTN_WIDTH }}
              // tap-ok: already 80 × full-card-height — the size is `inset-y-0` plus an inline `style` width, neither of which a class-string guard can see
              className={`flex items-center justify-center text-sm font-medium ${ACTION_BUTTON_TONES[a.tone]}`}
            >
              {a.label}
            </button>
          ))}
        </div>
      )}

      {/* Foreground card — translated by the gesture. */}
      <div
        // tap-ok: gesture surface, not a control. It wraps the entire card and
        // its handlers exist to interpret a horizontal drag; there is no discrete
        // target here to size, and its height IS the card's height.
        ref={cardRef}
        data-testid="swipe-row-foreground"
        onTouchStart={onTouchStart}
        onTouchEnd={onTouchEnd}
        onClickCapture={(e) => {
          // A drag or an open row swallows the tap (close instead of activate).
          if (open || g.current.dragged) {
            e.preventDefault()
            e.stopPropagation()
            ctx?.close()
            if (!ctx) setOffset(0)
            g.current.dragged = false
          }
        }}
        style={{
          transform: `translateX(${offset}px)`,
          transition: animating ? `transform ${ANIM_MS}ms ease-out` : 'none',
          touchAction: 'pan-y',
        }}
        // No own background: the wrapped card (MobileCard / NotificationCard)
        // provides its own opaque bg, which covers the reveal buttons when
        // closed. A hardcoded bg here would paint a white frame over colored
        // cards (e.g. notification unread tints). Children must be opaque.
        className="relative"
      >
        {children}
      </div>
    </div>
  )
}
