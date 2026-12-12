// components/admin/queue-page/StatusInlineSelect.tsx
//
// Hybrid status interaction. Renders as a StatusPill in the cell. Clicking
// opens a popover with the legal transitions from the row's current status,
// derived from `allowedTransitions[fromStatus]`. Picking a target either:
//   (a) fires `onTransition(rowId, from, to)` immediately (no reason required), OR
//   (b) opens FlagWithReasonDialog if the target is in `requiresReason` or
//       `optionalReason`.
//
// Uses React.useOptimistic for instant UI feedback: the pill flips to the
// target tone before the server action resolves. If the action fails, we
// revert and surface a toast (caller passes onError handler).
//
// Keyboard: the trigger opens the menu with Enter / Space / ArrowDown (first
// item) or ArrowUp (last); inside, arrows / Home / End rove with wrap and
// Escape / Tab close back onto the trigger. The menu is portaled under <body>,
// so every key typed in it is stopped there — the queue's window-level
// shortcut layer (a / c / f / j / x act on the HIGHLIGHTED row) never sees it.
// After a status change focus is restored VERIFIED (focusFirstAvailable), since
// the trigger may now be disabled (terminal status) or gone (row left the list).
// restoreAfterCommit relies on hosts updating optimistically: the new status must
// be in the DOM within one frame of commit resolving (all four current hosts run
// through QueueOptimisticProvider), or focus falls to <body> on a terminal change.

'use client'

import { useEffect, useId, useOptimistic, useRef, useState, useTransition } from 'react'
import { createPortal } from 'react-dom'
import StatusPill from './StatusPill'
import { STATUS_LABELS, type StatusTone } from './tokens'
import { TAP_MD } from '@/lib/ui/tap-target'
import { moveMenuFocus } from '@/lib/ui/menu-keys'
import { focusFirstAvailable } from '@/lib/ui/focus-fallback'

const menuItems = (menu: HTMLElement | null) =>
  Array.from(menu?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])

// Where focus should go once a status change has settled (see restoreAfterCommit).
type Restore = { trigger: HTMLElement | null; fallback: HTMLElement | null; hadFocus: boolean }

type Props = {
  rowId: string
  current: StatusTone
  allowedTargets: StatusTone[]                  // already filtered for `current`
  requiresReason: Set<StatusTone>
  optionalReason: Set<StatusTone>
  onTransition: (rowId: string, from: StatusTone, to: StatusTone, reason?: string) => Promise<{ ok: boolean; error?: string }>
  onError?: (msg: string) => void
  onOpenReasonDialog: (target: StatusTone, optional: boolean, commit: (reason?: string) => Promise<void>) => void
}

export default function StatusInlineSelect({
  rowId, current, allowedTargets, requiresReason, optionalReason,
  onTransition, onError, onOpenReasonDialog,
}: Props) {
  const [open, setOpen] = useState(false)
  const menuId = useId()
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const focusOnOpen = useRef<'first' | 'last' | null>(null)
  const [isPending, startTransition] = useTransition()
  const [optimistic, applyOptimistic] = useOptimistic<StatusTone, StatusTone>(
    current,
    (_prev, next) => next,
  )

  // Position the menu under the trigger button via getBoundingClientRect.
  // Using position: fixed so the menu escapes the table's overflow clip
  // (table cells with overflow-x: auto would otherwise hide the dropdown).
  // Right-aligned to the trigger's right edge with a 4px gap below.
  function placeMenu() {
    const t = triggerRef.current
    if (!t) return
    const rect = t.getBoundingClientRect()
    setMenuPos({ top: rect.bottom + 4, left: rect.right })
  }

  // Close on outside click + Escape; reposition on scroll/resize while open.
  useEffect(() => {
    if (!open) return
    // pointerdown, not mousedown: a tap on a non-interactive area on iPad
    // fires no mousedown (same fix as AccountMenu).
    function onDocClick(e: PointerEvent) {
      const t = e.target as Node | null
      if (!t) return
      if (menuRef.current?.contains(t)) return
      if (triggerRef.current?.contains(t)) return
      setOpen(false)
    }
    // Keys typed INSIDE the menu are handled (and stopped) by onMenuKeyDown;
    // this catches Escape / Tab while focus is still on the trigger (menu
    // opened by the mouse).
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented) return
      if (e.key === 'Escape') {
        setOpen(false)
        triggerRef.current?.focus()
      } else if (e.key === 'Tab') {
        setOpen(false)
      }
    }
    function onScrollOrResize() {
      placeMenu()
    }
    document.addEventListener('pointerdown', onDocClick)
    document.addEventListener('keydown', onKey)
    window.addEventListener('scroll', onScrollOrResize, true)
    window.addEventListener('resize', onScrollOrResize)
    return () => {
      document.removeEventListener('pointerdown', onDocClick)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', onScrollOrResize, true)
      window.removeEventListener('resize', onScrollOrResize)
    }
  }, [open])

  function openMenu(where: 'first' | 'last') {
    if (isPending || allowedTargets.length === 0) return
    placeMenu()
    focusOnOpen.current = where
    setOpen(true)
  }

  // Move focus onto the requested item once the portaled menu has rendered.
  useEffect(() => {
    if (!open || !menuPos || !focusOnOpen.current) return
    const list = menuItems(menuRef.current)
    ;(focusOnOpen.current === 'first' ? list[0] : list[list.length - 1])?.focus()
    focusOnOpen.current = null
  }, [open, menuPos])

  function closeMenu(focusTrigger: boolean) {
    setOpen(false)
    if (focusTrigger) triggerRef.current?.focus()
  }

  function onTriggerKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'ArrowDown') { e.preventDefault(); openMenu('first') }
    else if (e.key === 'ArrowUp') { e.preventDefault(); openMenu('last') }
  }

  function onMenuKeyDown(e: React.KeyboardEvent) {
    // Portaled under <body>: stop every key here so the queue's window-level
    // shortcut layer (a / c / f / j / x act on the HIGHLIGHTED row, which may not
    // be this one) never sees keys typed inside this menu.
    e.stopPropagation()
    if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); closeMenu(true); return }
    if (moveMenuFocus(e.key, menuItems(menuRef.current))) e.preventDefault()
  }

  async function commit(target: StatusTone, reason?: string) {
    applyOptimistic(target)
    const result = await onTransition(rowId, current, target, reason)
    if (!result.ok) {
      // React's useOptimistic auto-reverts to the actual state on next render.
      // We surface a toast via onError so the user knows.
      onError?.(result.error ?? 'Status change failed')
    }
  }

  function captureRestore(): Restore {
    const t = triggerRef.current
    const a = document.activeElement
    return {
      trigger: t,
      fallback: (t?.closest('[data-queue-focus-fallback]') as HTMLElement | null) ?? null,
      hadFocus: !!a && (a === t || !!menuRef.current?.contains(a)),
    }
  }

  function restoreAfterCommit(r: Restore) {
    // rAF: runs after React has applied the new status (or unmounted the row).
    requestAnimationFrame(() => {
      if (!r.hadFocus) return
      const a = document.activeElement
      const lost = !a || a === document.body || !a.isConnected ||
        (a === r.trigger && (r.trigger as HTMLButtonElement).disabled)
      if (!lost && a !== r.trigger) return // the user moved on — leave them there
      focusFirstAvailable([r.trigger, r.fallback])
    })
  }

  function pick(target: StatusTone) {
    const r = captureRestore()
    setOpen(false)
    // Focus the trigger BEFORE a reason dialog mounts: its trap records
    // document.activeElement as the opener, and the menu item is about to vanish.
    triggerRef.current?.focus()
    if (requiresReason.has(target) || optionalReason.has(target)) {
      onOpenReasonDialog(target, optionalReason.has(target), (reason) =>
        new Promise<void>((resolve) => {
          startTransition(async () => {
            await commit(target, reason)
            restoreAfterCommit(r)
            resolve()
          })
        }))
      return
    }
    startTransition(async () => {
      await commit(target)
      restoreAfterCommit(r)
    })
  }

  const menu = open && menuPos ? (
    <div
      ref={menuRef}
      id={menuId}
      role="menu"
      aria-label="Change status"
      onKeyDown={onMenuKeyDown}
      style={{ position: 'fixed', top: menuPos.top, left: menuPos.left, transform: 'translateX(-100%)' }}
      className="z-50 min-w-[8rem] bg-white rounded-md border border-gray-200 shadow-lg p-1 text-sm space-y-0.5"
    >
      {allowedTargets.map((t) => (
        <button
          key={t}
          type="button"
          role="menuitem"
          tabIndex={-1}
          onClick={() => pick(t)}
          className={`flex w-full items-center text-left px-1 py-0.5 rounded hover:bg-gray-50 focus:bg-gray-50 ${TAP_MD}`}
        >
          <StatusPill tone={t} />
        </button>
      ))}
    </div>
  ) : null

  const interactive = !isPending && allowedTargets.length > 0

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => (open ? closeMenu(false) : openMenu('first'))}
        onKeyDown={onTriggerKeyDown}
        className={`flex w-full items-center ${TAP_MD} ${interactive ? 'cursor-pointer hover:opacity-80' : ''}`}
        disabled={allowedTargets.length === 0}
        aria-disabled={isPending || undefined}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        title={isPending ? 'Saving…' : allowedTargets.length === 0 ? 'No transitions available' : 'Change status'}
      >
        {/* `block` mode on the pill makes every row's status take the same
            cell width regardless of label length — matches the Roster style.
            The chevron rides inside the pill via children so the pill stays
            self-contained and uniformly sized. */}
        <StatusPill tone={optimistic} block>
          {interactive && (
            <span
              aria-hidden="true"
              className={`text-[10px] leading-none opacity-70 transition-transform ${open ? 'rotate-180' : ''}`}
            >
              ▾
            </span>
          )}
        </StatusPill>
      </button>
      {menu && typeof document !== 'undefined' ? createPortal(menu, document.body) : null}
    </>
  )
}
