import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react'

interface FocusSettleArgs {
  /** A write (create / rename / delete / undo) is in flight. The trigger is disabled meanwhile. */
  busy: boolean
  /** The manage dialog's state (null = none). While it or Recent changes shows, that dialog owns focus. */
  dialog: unknown
  recentOpen: boolean
  open: boolean
  editingId: string | null
  triggerRef: RefObject<HTMLButtonElement | null>
  searchRef: RefObject<HTMLInputElement | null>
  /** Close the popover and dialog after a successful write (runs once nothing is pending, after the trigger took focus). */
  onSettle: () => void
}

/**
 * Where focus goes when a write ends (the picker's focus contract; see ManagedCombobox.a11y.test.tsx).
 * - requestSettle(): the write succeeded. Once nothing is pending, focus goes back to the trigger and the
 *   popover and dialog close. It waits because a disabled trigger cannot take focus, and closing first would
 *   drop focus on <body>.
 * - rememberFocus(had): a write started while something had focus. If focus is on <body> once it ends (a browser
 *   blurs a control that becomes disabled), it is put back instead of being left there.
 * - abandonFocus(): the user tabbed away mid-write; the settle still closes everything but leaves focus alone.
 * - focusSearchOnSettle(): the rename editor was just removed from under focus; the search box takes it, so
 *   Escape still works.
 */
export function useFocusSettle({ busy, dialog, recentOpen, open, editingId, triggerRef, searchRef, onSettle }: FocusSettleArgs) {
  const settleRef = useRef(false)
  const hadFocusRef = useRef(false)
  const prevBusyRef = useRef(false)
  const focusSearchRef = useRef(false)
  // The user tabbed away while the write ran: when it ends, focus stays where they went (Escape still refocuses).
  const skipRefocusRef = useRef(false)
  const onSettleRef = useRef(onSettle)
  onSettleRef.current = onSettle

  // A layout effect: the popover must be gone in the same commit that re-enables the trigger, not a tick later.
  useLayoutEffect(() => {
    const wasBusy = prevBusyRef.current
    prevBusyRef.current = busy
    if (busy) return
    if (settleRef.current) {
      settleRef.current = false
      hadFocusRef.current = false
      const skipRefocus = skipRefocusRef.current
      skipRefocusRef.current = false
      if (!skipRefocus) triggerRef.current?.focus()
      onSettleRef.current()
      return
    }
    if (focusSearchRef.current) {
      focusSearchRef.current = false
      searchRef.current?.focus()
    }
    if (wasBusy && hadFocusRef.current) {
      hadFocusRef.current = false
      const active = document.activeElement
      if (!dialog && !recentOpen && (active === null || active === document.body)) (open ? searchRef : triggerRef).current?.focus()
    }
    // The flags above are set by handlers that also change one of these (busy, editingId), so the effect always follows.
  }, [busy, dialog, recentOpen, open, editingId, triggerRef, searchRef])

  const requestSettle = useCallback(() => {
    settleRef.current = true
  }, [])
  const rememberFocus = useCallback((had: boolean) => {
    hadFocusRef.current = had
    skipRefocusRef.current = false // a new write starts clean
  }, [])
  const abandonFocus = useCallback(() => {
    skipRefocusRef.current = true
  }, [])
  const focusSearchOnSettle = useCallback(() => {
    focusSearchRef.current = true
  }, [])
  return { requestSettle, rememberFocus, focusSearchOnSettle, abandonFocus }
}
