// components/cmdk/CmdKDialog.tsx
'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { CommandDialog } from '@/components/ui/command'
import { useCmdK } from './CmdKProvider'
import { CmdKInput } from './CmdKInput'
import { CmdKResults } from './CmdKResults'
import { CmdKFooter } from './CmdKFooter'
import { highlightedPageHref } from './CmdKItem'
import { useOptionalFavourites } from '@/components/nav/FavouritesProvider'
import { pinnedIdFromValue } from '@/lib/cmdk/pinned-value'

/** Keys cmdk moves the highlight with (incl. its Ctrl+N/P/J/K bindings). */
function movesHighlight(e: KeyboardEvent<HTMLDivElement>): boolean {
  if (['ArrowDown', 'ArrowUp', 'Home', 'End', 'PageDown', 'PageUp'].includes(e.key)) return true
  return e.ctrlKey && ['n', 'p', 'j', 'k'].includes(e.key.toLowerCase())
}

export function CmdKDialog() {
  const { open, setOpen, onCloseAutoFocus, entitySearch, unpinSite, pinnedSites } = useCmdK()
  const fav = useOptionalFavourites()
  const [input, setInput] = useState('')
  const [commandMode, setCommandMode] = useState(false)

  // A late Pinned group claims the highlight. On a first open the pins are
  // fetched AFTER cmdk highlighted its first Recent/Page row, and the group
  // then renders ABOVE that row. If the person has not moved the highlight
  // (keys or mouse) or typed anything this session, send cmdk a Home key —
  // its own handler selects the first row (the first pin) and keeps
  // aria-activedescendant and scrolling in step, which setting a controlled
  // `value` from outside does not (cmdk 1.1.1). Never steal it otherwise.
  const commandRef = useRef<HTMLDivElement>(null)
  const movedRef = useRef(false)
  const typedRef = useRef(false)
  const claimingRef = useRef(false)
  const hadPinsRef = useRef(false)
  const hasPins = !!pinnedSites?.length

  useEffect(() => {
    if (open) return
    movedRef.current = false
    typedRef.current = false
    hadPinsRef.current = false
  }, [open])

  useEffect(() => {
    const arrived = hasPins && !hadPinsRef.current
    hadPinsRef.current = hasPins
    if (!open || !arrived || !entitySearch || movedRef.current || typedRef.current) return
    // A query kept across a quick reopen (Radix keeps the tree mounted through
    // the exit animation) hides the Pinned group: Home would land on a result.
    if (input !== '' || commandMode) return
    const root = commandRef.current
    const first = root?.querySelector('[cmdk-item]')
    if (!root || !first || !pinnedIdFromValue(first.getAttribute('data-value'))) return
    if (first.getAttribute('data-selected') === 'true') return
    claimingRef.current = true
    try {
      root.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))
    } finally {
      claimingRef.current = false
    }
  }, [open, hasPins, entitySearch, input, commandMode])

  const onPointerMove = useCallback(() => {
    movedRef.current = true
  }, [])

  const onChange = useCallback((next: string, cmd: boolean) => {
    // CmdKInput strips a leading '>', so command mode counts as typing too.
    if (next !== '' || cmd) typedRef.current = true
    setInput(next)
    setCommandMode(cmd)
  }, [])

  // ⌘⌫ / Ctrl+⌫ on a highlighted pinned row unpins it. cmdk calls this before
  // its own key handling and honours preventDefault; plain Backspace is left
  // alone so the input keeps editing. The highlighted row is read from cmdk's
  // own selection marker (this handler sits outside <Command>, where the store
  // hook is not available).
  const onKeyDown = useCallback((e: KeyboardEvent<HTMLDivElement>) => {
    if (!claimingRef.current && movesHighlight(e)) movedRef.current = true
    // ⌘D / Ctrl+D on a highlighted page row adds/removes it as a favourite.
    if ((e.key === 'd' || e.key === 'D') && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && fav?.persist) {
      const href = highlightedPageHref(e.currentTarget)
      if (!href) return // not a page row: leave the browser's own ⌘D alone
      e.preventDefault() // no bookmark dialog
      if (e.repeat) return // one press, one toggle
      fav.toggle(href)
      return
    }
    if (!entitySearch || e.key !== 'Backspace' || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return
    const selected = e.currentTarget.querySelector('[cmdk-item][data-selected="true"]')
    const id = pinnedIdFromValue(selected?.getAttribute('data-value'))
    if (!id) return
    e.preventDefault() // the input must not also delete (or word-delete) text
    if (e.repeat) return // one press, one unpin (unpinSite itself ignores a site already pending)
    void unpinSite(id)
  }, [entitySearch, unpinSite, fav])

  return (
    <CommandDialog
      open={open}
      onOpenChange={setOpen}
      onCloseAutoFocus={onCloseAutoFocus}
      onKeyDown={onKeyDown}
      commandRef={commandRef}
      onPointerMove={onPointerMove}
    >
      <CmdKInput onChange={onChange} />
      <CmdKResults input={input} commandMode={commandMode} />
      <CmdKFooter />
    </CommandDialog>
  )
}
