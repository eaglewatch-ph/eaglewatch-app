'use client'

import { useEffect, useId, useLayoutEffect, useRef, useState, useTransition } from 'react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { sameOptionLabel, validateOptionLabel } from '@/lib/option-lists/registry'
import { undoMessage } from '@/lib/option-lists/undo-format'
import type {
  ChangeRow,
  CreateOutcome,
  DeleteOutcome,
  ManagedOption,
  ManagedResult,
  RenameOutcome,
  UndoOutcome,
} from '@/lib/option-lists/types'
import { ManageDialog, recordCount, type DialogState } from '@/components/managed-combobox/ManageDialogs'
import { RecentChangesDialog } from '@/components/managed-combobox/RecentChangesDialog'
import { ManagedRow } from '@/components/managed-combobox/ManagedRow'
import { useFocusSettle } from '@/components/managed-combobox/useFocusSettle'
import {
  applyRename,
  byLabel,
  canonicalValue,
  filterByQuery,
  findSelected,
  hasNoExactLabel,
  isOptionSelected,
  resolveEmitted,
  selectionAfterUndo,
  typedQuery,
  type SortItems,
  valueOf as optionValue,
  type ChangeContext,
} from '@/components/managed-combobox/selection'

export interface ManagedComboboxProps {
  options: ManagedOption[]
  ariaLabel: string
  name?: string // renders the validatable proxy <input name>
  valueKind?: 'label' | 'id' // what is emitted; default 'label'
  value?: string // controlled (emitted value)
  defaultValue?: string // uncontrolled initial value
  onChange?: (value: string, option: ManagedOption | null) => void
  fallbackLabel?: string // id-kind: label to show for a value not in `options`
  required?: boolean
  placeholder?: string
  /** id of a visible help line outside the combobox, joined to the trigger's aria-describedby. */
  describedBy?: string
  id?: string
  noun?: string // 'city' → 'Add “x” as a new city'
  nounPlural?: string // 'cities' → the Recent changes dialog title
  usageLabel?: string // 'detachments, employees, …' for confirm copy
  canAdd?: boolean
  canManage?: boolean
  allowFreeText?: boolean // 'Use “x”' (not saved to the list)
  allowClear?: boolean // default: !required
  onCreate?: (label: string) => Promise<ManagedResult<CreateOutcome>>
  onRename?: (option: ManagedOption, newLabel: string) => Promise<ManagedResult<RenameOutcome>>
  onDelete?: (option: ManagedOption) => Promise<ManagedResult<DeleteOutcome>>
  /** Undo one journalled change. Enables the toast Undo button and the dialog (with canManage). */
  onUndo?: (changeId: number) => Promise<ManagedResult<UndoOutcome>>
  /** The list's recent changes, for the Recent changes dialog. */
  onFetchChanges?: () => Promise<ManagedResult<{ changes: ChangeRow[] }>>
  /** Re-read the options after an undo re-created or renamed entries. */
  onReload?: () => Promise<ManagedResult<{ options: ManagedOption[] }>>
  /** The record this form edits. After an undo restored it, the field follows the record. */
  boundRecord?: { table: string; id: string }
  /** The options are still being fetched: a value not in the (empty) list is not yet "not in list". */
  loading?: boolean
  /** The list could not be loaded (an outage, not an empty list): the popover says so instead of a bare "No matches.". */
  degraded?: boolean
  /** How the list is ordered after an add, a rename, a merge or a reload. Default: by label. */
  sortItems?: SortItems
  /** Replaces the text under the Recent changes dialog title (a list that journals only merges says so). */
  historyDescription?: string
  /**
   * Told when a write (add / rename / merge / delete / undo) starts and when it has settled, so the parent form can
   * hold its Save: until then the hidden input may still carry the value from before the write.
   */
  onBusyChange?: (busy: boolean) => void
  className?: string
}

const MAX_VISIBLE = 200
const PRESS_GRACE_MS = 300
// Server actions REJECT (not just return ok:false) on a deploy with stale action ids and on network
// failures; an uncaught throw inside an async transition goes to the error boundary and loses the form.
const SAVE_FAILED = 'Couldn’t save — try again.'
const UNDO_FAILED = 'Couldn’t undo — try again.'
const RELOAD_FAILED = 'Undone, but the list didn’t refresh — reload the page to see it.'
const UNDO_TOAST_MS = 10000 // matches BulkResolveDrift's toast Undo
const deleteFailed = (label: string) => `Couldn’t delete “${label}” — try again, or reload the page if it keeps failing.`
const DEGRADED_FREE = 'Couldn’t load the list — you can still type a value.'
const DEGRADED_PICK = 'Couldn’t load the list — reload the page to pick from it.'
const UNDO_WAIT = 'Wait for the current change to finish, then undo.'
// A fixed sonner id: a repeated busy Undo click replaces this notice instead of stacking another.
const UNDO_WAIT_TOAST_ID = 'managed-combobox-undo-wait'

export default function ManagedCombobox({
  options,
  ariaLabel,
  name,
  valueKind = 'label',
  value,
  defaultValue,
  onChange,
  fallbackLabel,
  required,
  placeholder = '— Select —',
  describedBy,
  id,
  noun,
  nounPlural,
  usageLabel,
  canAdd,
  canManage,
  allowFreeText,
  allowClear,
  onCreate,
  onRename,
  onDelete,
  onUndo,
  onFetchChanges,
  onReload,
  boundRecord,
  loading,
  degraded,
  sortItems = byLabel,
  historyDescription,
  onBusyChange,
  className,
}: ManagedComboboxProps) {
  const [items, setItems] = useState<ManagedOption[]>(options)
  useEffect(() => setItems(options), [options])
  // The undo flow runs from a toast, long after the render that made it.
  const itemsRef = useRef(items)
  itemsRef.current = items

  const isId = valueKind === 'id'
  const controlled = value !== undefined
  // Label kind: a case/whitespace variant of a listed label is the listed label.
  const [inner, setInner] = useState(() => canonicalValue(options, isId, defaultValue ?? ''))
  const rawValue = controlled ? (value as string) : inner
  const emitted = resolveEmitted(items, isId, rawValue)
  // The async handlers below read the CURRENT selection after an await.
  const emittedRef = useRef(emitted)
  emittedRef.current = emitted

  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeIdx, setActiveIdx] = useState(0)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editText, setEditText] = useState('')
  const [dialog, setDialog] = useState<DialogState | null>(null)
  const [isPending, startTransition] = useTransition()
  const [undoBusy, setUndoBusy] = useState(false)
  const undoBusyRef = useRef(false) // catches a same-tick double click that state would miss
  // The toast's Undo reads this synchronously, long after the render that made the toast.
  const writePendingRef = useRef(false)
  const [recentOpen, setRecentOpen] = useState(false)
  // changeId → the emitted value just before / just after that change, for every change THIS tab made.
  // Outlives the 10 s toast so Recent changes undoes it the same way; a successful undo removes its entry.
  const ctxByChangeRef = useRef(new Map<number, ChangeContext>())
  const mountedRef = useRef(true)
  const outsideFocusTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearTimeout(outsideFocusTimerRef.current)
    }
  }, [])
  // A pointer press that started inside the picker (see onWrapPointerDown); Tab-away ignores focus changes while it lasts.
  const pressRef = useRef(false)
  const pressTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const pressCleanupRef = useRef<(() => void) | undefined>(undefined)
  useEffect(
    () => () => {
      clearTimeout(pressTimerRef.current)
      pressCleanupRef.current?.()
    },
    [],
  )
  const busy = isPending || undoBusy
  writePendingRef.current = isPending
  // Reported in the commit that changes it (a layout effect: the parent's Save re-renders before paint), so "not busy"
  // means the selection a write made is already in the hidden input, and Save is never held a frame past it.
  const onBusyChangeRef = useRef(onBusyChange)
  onBusyChangeRef.current = onBusyChange
  useLayoutEffect(() => {
    onBusyChangeRef.current?.(busy)
  }, [busy])
  // Unmounted mid-write (a tab switch, a closed panel): never leave the parent's Save held.
  useEffect(() => () => onBusyChangeRef.current?.(false), [])
  const undoEnabled = !!canManage && !!onUndo
  const historyEnabled = undoEnabled && !!onFetchChanges
  // Bumped after a toast Undo so an open Recent changes dialog re-reads its rows (a dialog Undo reloads itself).
  const [historyTick, setHistoryTick] = useState(0)
  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const { requestSettle, rememberFocus, focusSearchOnSettle, abandonFocus } = useFocusSettle({
    busy,
    dialog,
    recentOpen,
    open,
    editingId,
    triggerRef,
    searchRef,
    onSettle: () => {
      setDialog(null)
      setOpen(false)
      setEditingId(null)
    },
  })
  const [notice, setNotice] = useState(false)
  // Set by the proxy's `invalid` event (form validation, reportValidity()); shown only while nothing is chosen.
  const [requiredError, setRequiredError] = useState(false)
  // Any value (a pick, or one the parent sets) or dropping `required` ends it: a later reset to empty is not a new invalid.
  useEffect(() => {
    if (emitted !== '' || !required) setRequiredError(false)
  }, [emitted, required])
  useEffect(() => setNotice(!!degraded && open), [degraded, open])
  // The same one-commit-later fill for "Loading…", so a screen reader hears it (the visible row inside the listbox is not a live region).
  const [loadingNote, setLoadingNote] = useState(false)
  useEffect(() => setLoadingNote(!!loading && open), [loading, open])
  const baseId = useId()
  const listboxId = `${baseId}-listbox`
  const requiredId = `${baseId}-required`

  const selected = findSelected(items, isId, emitted)
  const clearable = (allowClear ?? !required) && emitted !== ''

  // Read by the document mousedown listener, which is not re-bound when busy changes. Through a ref, like runUndoRef.
  const settleIfBusyRef = useRef<() => void>(undefined)
  settleIfBusyRef.current = () => {
    if (busy) requestSettle()
  }
  useEffect(() => {
    if (!open) return
    function onDocClick(e: MouseEvent) {
      if (wrapRef.current?.contains(e.target as Node)) return
      // A press on the trigger's own <label>: the label's click toggles the menu shut, so closing here would reopen it.
      const onOwnLabel = e.target instanceof Element && e.target.closest('label')?.control === triggerRef.current
      if (!onOwnLabel) setOpen(false)
      // Mid-write the disabled trigger takes no label click, so the press would do nothing: close once the write ends, like Escape.
      else settleIfBusyRef.current?.()
      // After the browser has applied the click's own focus change: if nothing took focus, give it back to the trigger.
      clearTimeout(outsideFocusTimerRef.current)
      outsideFocusTimerRef.current = setTimeout(() => {
        if (mountedRef.current && (document.activeElement === null || document.activeElement === document.body)) {
          triggerRef.current?.focus()
        }
      }, 0)
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [open])

  // WebKit parks focus on an ANCESTOR (e.g. <main tabindex="-1">) after a press on non-focusable popover content, and
  // onWrapBlur keeps the menu open for that. From there the wrapper's own Escape and Tab-away never fire, so while the
  // menu is open the document watches: Escape with focus on an ancestor closes and refocuses the trigger; focus landing
  // on a real element outside (not an ancestor, not this picker's own dialogs) is Tab-away. Through a ref, like runUndoRef.
  const parkedFocusRef = useRef<{ key: (e: KeyboardEvent) => void; focus: (e: FocusEvent) => void }>(undefined)
  parkedFocusRef.current = {
    key: (e) => {
      // A key press means the pointer press is over, wherever focus is parked (onWrapKeyDownCapture only sees keys inside).
      pressRef.current = false
      const wrap = wrapRef.current
      const active = document.activeElement
      if (e.key !== 'Escape' || dialog || recentOpen || !wrap || !active || wrap.contains(active) || !active.contains(wrap)) return
      e.preventDefault()
      if (busy) requestSettle()
      else closeAndFocus()
    },
    focus: (e) => {
      const wrap = wrapRef.current
      const to = e.target
      if (dialog || recentOpen || pressRef.current || !wrap || !(to instanceof Node) || wrap.contains(to) || to.contains(wrap)) return
      closeMenu()
      abandonFocus()
    },
  }
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => parkedFocusRef.current?.key(e)
    const onFocusIn = (e: FocusEvent) => parkedFocusRef.current?.focus(e)
    document.addEventListener('keydown', onKey)
    document.addEventListener('focusin', onFocusIn)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('focusin', onFocusIn)
    }
  }, [open])

  const typed = typedQuery(query)
  const filtered = filterByQuery(items, typed.toLowerCase())
  const visible = filtered.slice(0, MAX_VISIBLE)
  const noExact = hasNoExactLabel(items, typed)
  // While the list is still loading, 'no exact match' is unknown: neither the Add nor the Use row is offered yet.
  const actionKind: 'add' | 'use' | null = loading || !noExact ? null : canAdd && onCreate ? 'add' : allowFreeText ? 'use' : null
  const total = visible.length + (actionKind ? 1 : 0)
  const hi = total === 0 ? -1 : Math.min(activeIdx, total - 1)
  const actionIdx = visible.length

  useEffect(() => {
    if (!open) return
    document.getElementById(`${baseId}-opt-${hi}`)?.scrollIntoView?.({ block: 'nearest' })
  }, [hi, open, baseId])

  // Called as a write starts: remembers that something had focus, and moves it off a control the write is about to
  // disable (a clicked Add row, the rename editor) onto the search box, which stays enabled.
  function holdFocus() {
    const active = document.activeElement
    rememberFocus(active !== null && active !== document.body)
    if (open && active && active !== searchRef.current && wrapRef.current?.contains(active)) searchRef.current?.focus()
  }

  function emit(next: string, opt: ManagedOption | null) {
    setRequiredError(false)
    if (!controlled) setInner(next)
    onChange?.(next, opt)
  }

  const valueOf = (o: ManagedOption) => optionValue(isId, o)
  const isSelected = (o: ManagedOption) => isOptionSelected(isId, emittedRef.current, o)

  function openMenu() {
    setOpen(true)
    setQuery('')
    setActiveIdx(0)
    setEditingId(null)
  }

  function closeMenu() {
    setOpen(false)
    setEditingId(null)
  }

  // Closing the popover while focus is inside it would drop focus on <body>: put it on the trigger first.
  function closeAndFocus() {
    triggerRef.current?.focus()
    closeMenu()
  }

  function pick(o: ManagedOption) {
    emit(valueOf(o), o)
    closeAndFocus()
  }

  function pickClear() {
    emit('', null)
    closeAndFocus()
  }

  function runAction() {
    if (actionKind === 'add') runCreate(typed)
    else if (actionKind === 'use') {
      emit(typed, null)
      closeAndFocus()
    }
  }

  // The success toast of a journalled change: remembers what it did to the selection and offers Undo.
  function successToast(message: string, changeId: number | null, before: string, after: string) {
    if (changeId == null) {
      toast.success(message)
      return
    }
    ctxByChangeRef.current.set(changeId, { before, after })
    if (!undoEnabled) {
      toast.success(message)
      return
    }
    toast.success(message, {
      duration: UNDO_TOAST_MS,
      // Through the ref: the toast outlives this render, and a stale closure would undo with stale props.
      action: {
        label: 'Undo',
        onClick: (event) => {
          // Busy: sonner would delete the toast after this handler, losing the 10 s window with no sign the
          // click was dropped. Keep the toast (preventDefault) and say why nothing happened.
          if (writePendingRef.current || undoBusyRef.current) {
            event.preventDefault()
            toast.info(UNDO_WAIT, { id: UNDO_WAIT_TOAST_ID })
            return
          }
          void runUndoRef.current(changeId).then((done) => {
            if (done && mountedRef.current) setHistoryTick((t) => t + 1)
          })
        },
      },
    })
  }

  async function runUndo(changeId: number): Promise<boolean> {
    // Not while a write is in flight: its result is about to rewrite the list and the selection.
    if (!onUndo || undoBusyRef.current || isPending) return false
    holdFocus()
    undoBusyRef.current = true
    setUndoBusy(true)
    try {
      let res: Awaited<ReturnType<typeof onUndo>>
      try {
        res = await onUndo(changeId)
      } catch {
        toast.error(UNDO_FAILED)
        return false
      }
      if (!res.ok) {
        toast.error(res.error)
        return false
      }
      if (mountedRef.current) restoreSelection(res, ctxByChangeRef.current.get(changeId))
      if (mountedRef.current && onReload) {
        let fresh: Awaited<ReturnType<typeof onReload>>
        try {
          fresh = await onReload()
        } catch {
          fresh = { ok: false, error: RELOAD_FAILED }
        }
        if (fresh.ok) {
          if (mountedRef.current) setItems([...fresh.options].sort(sortItems))
        } else {
          toast.error(RELOAD_FAILED)
        }
      }
      ctxByChangeRef.current.delete(changeId)
      toast.success(undoMessage(res))
      return true
    } finally {
      undoBusyRef.current = false
      if (mountedRef.current) setUndoBusy(false)
    }
  }
  const runUndoRef = useRef(runUndo)
  runUndoRef.current = runUndo

  // Puts the selection back after an undo. Rule 1: this tab moved it, so only that decides. Rule 2: the
  // change did not move it here, but the record this form edits was restored, so the field follows it.
  function restoreSelection(out: UndoOutcome, ctx: ChangeContext | undefined) {
    const to = selectionAfterUndo({ isId, current: emittedRef.current, ctx, boundRecord, out, items: itemsRef.current })
    if (!to) return
    // The undo re-created an entry the list no longer holds, and the reload that lists it comes after: list it now
    // (like an add) so an id-kind trigger shows its name, not the raw id. The reload then replaces it with the server's row.
    const opt = to.option
    if (opt.id) setItems((cur) => (cur.some((x) => x.id === opt.id) ? cur : [...cur, opt].sort(sortItems)))
    emit(to.value, opt)
  }

  function runCreate(text: string) {
    if (!onCreate) return
    const v = validateOptionLabel(text)
    if (!v.ok) {
      toast.error(v.error)
      return
    }
    holdFocus()
    startTransition(async () => {
      let res: Awaited<ReturnType<typeof onCreate>>
      try {
        res = await onCreate(v.label)
      } catch {
        toast.error(SAVE_FAILED)
        return
      }
      if (!res.ok) {
        toast.error(res.error)
        return
      }
      const existing = itemsRef.current.find((o) => o.id === res.option.id)
      // An existing entry keeps its own count (the action reports count 0 when it only resolved it) but takes
      // the server's label: another tab may have renamed it since this list loaded.
      const opt = existing ? { ...existing, label: res.option.label } : res.option
      setItems((cur) =>
        cur.some((x) => x.id === opt.id)
          ? cur.map((x) => (x.id === opt.id ? { ...x, label: opt.label } : x)).sort(sortItems)
          : [...cur, opt].sort(sortItems),
      )
      emit(valueOf(opt), opt)
      if (res.created) {
        // nothing to say: the new entry is simply selected
      } else if (res.viaAlias) {
        toast.info(`“${v.label}” was merged into “${res.option.label}” — selected that.`)
      } else {
        toast.info(`“${res.option.label}” is already in the list — selected it.`)
      }
      setQuery('')
      requestSettle()
    })
  }

  function stopEditing() {
    setEditingId(null)
    focusSearchOnSettle()
  }

  function startRename(o: ManagedOption) {
    setEditingId(o.id)
    setEditText(o.label)
  }

  function commitRename(o: ManagedOption) {
    const v = validateOptionLabel(editText)
    if (!v.ok) {
      toast.error(v.error)
      return
    }
    if (v.label === o.label) {
      stopEditing()
      return
    }
    const other = items.find((x) => x.id !== o.id && sameOptionLabel(x.label, v.label))
    if (other) {
      setDialog({ kind: 'merge', option: o, newLabel: v.label, target: other })
      closeMenu()
    } else if ((o.count ?? 0) > 0) {
      setDialog({ kind: 'rename', option: o, newLabel: v.label })
      closeMenu()
    } else {
      runRename(o, v.label)
    }
  }

  function runRename(o: ManagedOption, newLabel: string) {
    if (!onRename) return
    holdFocus()
    startTransition(async () => {
      let res: Awaited<ReturnType<typeof onRename>>
      try {
        res = await onRename(o, newLabel)
      } catch {
        toast.error(SAVE_FAILED)
        setDialog(null)
        return
      }
      if (!res.ok) {
        toast.error(res.error)
        setDialog(null)
        return
      }
      const wasSelected = isSelected(o)
      const before = emittedRef.current
      let after = before
      // The target is read from the freshest list; the state update is functional, so a list that changed
      // while the rename ran (new options, a reload) is rewritten, not overwritten.
      const nextItems = applyRename(itemsRef.current, o, res, sortItems)
      setItems((cur) => applyRename(cur, o, res, sortItems))
      if (wasSelected) {
        const target = nextItems.find((x) => x.id === res.option.id) ?? res.option
        const nextValue = valueOf(target)
        // Always tell the host, even when the value (an id) is unchanged: the option's label is what moved.
        emit(nextValue, target)
        after = nextValue
      }
      successToast(
        res.merged
          ? `Merged into “${res.option.label}” — ${recordCount(res.affected)} updated.`
          : `Renamed — ${recordCount(res.affected)} updated.`,
        res.changeId,
        before,
        after,
      )
      requestSettle()
    })
  }

  function startDelete(o: ManagedOption) {
    const used = o.count ?? 0
    setDialog(used > 0 ? { kind: 'blocked', option: o, usage: used } : { kind: 'delete', option: o })
    closeMenu()
  }

  function runDelete(o: ManagedOption) {
    if (!onDelete) return
    holdFocus()
    startTransition(async () => {
      let res: Awaited<ReturnType<typeof onDelete>>
      try {
        res = await onDelete(o)
      } catch {
        toast.error(deleteFailed(o.label))
        setDialog(null)
        return
      }
      if (!res.ok) {
        toast.error(res.error)
        setDialog(null)
        return
      }
      if (res.deleted) {
        const wasSelected = isSelected(o)
        const before = emittedRef.current
        setItems((cur) => cur.filter((x) => x.id !== o.id))
        if (wasSelected) emit('', null)
        successToast(`Deleted “${o.label}”.`, res.changeId, before, wasSelected ? '' : before)
        requestSettle()
      } else {
        // Someone used it since this list loaded: show the block with the real number.
        const updated = { ...o, count: res.usage }
        setItems((cur) => cur.map((x) => (x.id === o.id ? updated : x)))
        setDialog({ kind: 'blocked', option: updated, usage: res.usage })
      }
    })
  }

  function onSearchKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (!open) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIdx(Math.min(hi + 1, Math.max(0, total - 1)))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIdx(Math.max(hi - 1, 0))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (busy) return
      if (hi >= 0 && hi < visible.length) pick(visible[hi])
      else if (actionKind) runAction()
    }
  }

  // Escape from ANYWHERE in the popover (rows, icon buttons, the trigger), not only the search box. The rename
  // editor handles its own Escape first (cancel the edit) and stops it here. stopPropagation keeps the key from
  // reaching React ancestors with their own onKeyDown (a host sheet's handler). It does NOT stop Radix layers
  // (Dialog, Sheet, Popover): they listen on document in the capture phase, before React sees the event, so a
  // picker inside a Radix layer can still have that layer close on the same Escape. Same shape as AccountMenu's onKeyDown.
  function onWrapKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.key !== 'Escape' || !open) return
    e.preventDefault()
    e.stopPropagation()
    if (busy) requestSettle() // a write is running: close and refocus when it ends
    else closeAndFocus()
  }

  // A mouse/touch press inside the picker. WebKit does not focus a pressed <button>: focus moves to the nearest
  // focusable ANCESTOR (e.g. <main tabindex="-1">), which looks like tabbing away on mousedown, before the click
  // lands. The press is tracked from pointerdown until shortly after pointerup / pointercancel / click (the grace
  // covers the compat mouse events a touch tap fires after pointerup).
  function onWrapPointerDown() {
    pressRef.current = true
    clearTimeout(pressTimerRef.current)
    pressCleanupRef.current?.()
    const types = ['pointerup', 'pointercancel', 'click'] as const
    const release = () => {
      cleanup()
      clearTimeout(pressTimerRef.current)
      pressTimerRef.current = setTimeout(() => {
        pressRef.current = false
      }, PRESS_GRACE_MS)
    }
    const cleanup = () => {
      for (const t of types) document.removeEventListener(t, release, true)
      pressCleanupRef.current = undefined
    }
    for (const t of types) document.addEventListener(t, release, true)
    pressCleanupRef.current = cleanup
  }

  // A key press means the pointer press is over (a fast keyboard user can Tab out within the grace window).
  function onWrapKeyDownCapture() {
    pressRef.current = false
  }

  // Tab-away: keyboard focus left the picker for a real element outside it. Closes without pulling focus back (it
  // stays where the user tabbed) and drops any open rename edit. Never Tab-away: a null relatedTarget (Safari/iOS
  // do not focus a tapped <button>; a window blur or a removed element also report null), a pointer press that
  // started inside the picker, and focus moving to an ancestor that CONTAINS the picker (WebKit's tabindex=-1
  // container; a keyboard Tab never moves focus to an ancestor). Portaled dialogs are not a case: the menu closes
  // before any of them opens. DOM containment, not React's tree, decides "outside".
  function onWrapBlur(e: React.FocusEvent<HTMLDivElement>) {
    const next = e.relatedTarget
    const wrap = wrapRef.current
    if (!open || !wrap || !(next instanceof Node)) return
    if (!wrap.contains(e.target as Node) || wrap.contains(next)) return
    if (pressRef.current || next.contains(wrap)) return
    closeMenu()
    abandonFocus() // a write still running must not pull focus back to the trigger when it ends
  }

  function onEditKeyDown(e: React.KeyboardEvent<HTMLInputElement>, o: ManagedOption) {
    if (e.key === 'Enter') {
      e.preventDefault()
      if (!busy) commitRename(o)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      stopEditing()
    }
  }

  function onConfirmRename() {
    if (dialog && (dialog.kind === 'rename' || dialog.kind === 'merge')) runRename(dialog.option, dialog.newLabel)
  }

  function onConfirmDelete() {
    if (dialog && dialog.kind === 'delete') runDelete(dialog.option)
  }

  function onMergeInto(target: ManagedOption) {
    if (dialog && dialog.kind === 'blocked') runRename(dialog.option, target.label)
  }

  // Radix would send focus back to whatever had it when the dialog opened, which is gone by then (the popover closed).
  const returnFocus = (e: Event) => {
    e.preventDefault()
    triggerRef.current?.focus()
  }

  const triggerLabel = selected
    ? selected.label
    : emitted !== ''
      ? isId
        ? (fallbackLabel ?? emitted)
        : emitted
      : null

  // Label kind: free text outside the list. Id kind: only when the list is KNOWN complete (healthy, non-empty): a
  // degraded list or a pending account's empty one cannot say a value is "not in list" (R-T9-MINORS M1).
  const showNotInList = !selected && !loading && (!isId || (fallbackLabel !== undefined && fallbackLabel !== '' && !degraded && items.length > 0))

  // `TAP_MD` rather than a bigger `h-*`: 44px below `md`, the usual `h-10` from `md` up
  // (same trigger as SearchableSelect). `text-base md:text-sm` stops iOS zooming on focus.
  const showRequired = !!required && requiredError && emitted === ''
  const triggerCls = cn(
    'w-full h-10 rounded-md border border-gray-300 bg-white px-3 text-base md:text-sm text-left text-gray-900 truncate focus:outline-none focus:ring-2 focus:ring-blue-400',
    TAP_MD,
  )

  return (
    // tap-ok: the wrapper is not a tap target; it only observes key / blur / pointer-down events bubbling up from the
    // real controls inside it (the trigger, the rows).
    <div
      ref={wrapRef}
      className={cn('relative', className)}
      onKeyDown={onWrapKeyDown}
      onKeyDownCapture={onWrapKeyDownCapture}
      onBlur={onWrapBlur}
      onPointerDownCapture={onWrapPointerDown}
    >
      <div className="relative">
        <button
          type="button"
          ref={triggerRef}
          id={id}
          aria-label={ariaLabel}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-invalid={showRequired || undefined}
          aria-describedby={[describedBy, showRequired ? requiredId : undefined].filter(Boolean).join(' ') || undefined}
          disabled={busy}
          onClick={() => (open ? closeMenu() : openMenu())}
          className={triggerCls}
        >
          {triggerLabel !== null ? (
            <span className="block truncate">
              {triggerLabel}
              {showNotInList && <span className="ml-2 text-xs text-amber-600">not in list</span>}
            </span>
          ) : (
            <span className="block truncate text-gray-400">{placeholder}</span>
          )}
        </button>

        {name && (
          // The validatable proxy. Not readOnly (constraint validation skips readOnly inputs, so
          // `required` would never fire) — the no-op onChange keeps React quiet instead.
          // Sitting on the trigger's bottom edge is what anchors the native bubble there.
          // tap-ok: a 1px invisible, aria-hidden, tabIndex -1, pointer-events-none validation proxy — never
          // touched; the trigger button above is the real target.
          <input
            type="text"
            name={name}
            value={emitted}
            required={required}
            onChange={() => {}}
            // Native validation and reportValidity() focus this aria-hidden input: hand focus to the visible trigger
            // and surface the error as text the trigger is described by.
            onFocus={() => triggerRef.current?.focus()}
            onInvalid={() => setRequiredError(true)}
            tabIndex={-1}
            aria-hidden="true"
            className="absolute inset-x-0 bottom-0 h-px opacity-0 pointer-events-none text-base"
          />
        )}
      </div>

      {open && (
        <div className="absolute left-0 right-0 z-30 mt-1 bg-white border border-gray-200 rounded-lg shadow-lg overflow-hidden">
          <div className="p-2 border-b border-gray-100">
            <input
              autoFocus
              ref={searchRef}
              role="combobox"
              aria-label={`Search ${ariaLabel}`}
              aria-expanded={open}
              aria-controls={listboxId}
              aria-autocomplete="list"
              aria-activedescendant={hi >= 0 && editingId === null ? `${baseId}-opt-${hi}` : undefined}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value)
                setActiveIdx(0)
              }}
              onKeyDown={onSearchKeyDown}
              placeholder="Search…"
              className={`w-full text-base md:text-sm border border-gray-200 rounded-md px-2 py-1.5 text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-400 ${TAP_MD}`}
            />
          </div>
          {/* A live region only announces text that arrives after it exists: it is always rendered, and filled one
              commit after the popover opened (`notice`). */}
          <p
            role="status"
            className={notice ? 'px-3 py-2 text-xs text-amber-700 bg-amber-50 border-b border-amber-100' : loadingNote ? 'sr-only' : undefined}
          >
            {notice ? (allowFreeText ? DEGRADED_FREE : DEGRADED_PICK) : loadingNote ? 'Loading…' : null}
          </p>
          <div role="listbox" id={listboxId} aria-label={ariaLabel} aria-busy={loading || undefined} className="max-h-72 overflow-y-auto">
            {clearable && (
              <button
                type="button"
                disabled={busy}
                onClick={pickClear}
                className={`flex w-full items-center text-left px-3 py-1.5 text-xs text-gray-500 hover:bg-gray-50 border-b border-gray-100 disabled:opacity-50 ${TAP_MD}`}
              >
                Clear selection
              </button>
            )}
            {loading && <p aria-hidden="true" className="px-3 py-3 text-sm text-gray-400">Loading…</p>}
            {!loading && visible.length === 0 && !actionKind && <p className="px-3 py-3 text-sm text-gray-400">No matches.</p>}
            {visible.map((o, i) => (
              <ManagedRow
                key={o.id}
                option={o}
                optionDomId={`${baseId}-opt-${i}`}
                highlighted={i === hi}
                selected={isSelected(o)}
                editing={editingId === o.id}
                editText={editText}
                busy={busy}
                canRename={!!canManage && !!onRename}
                canDelete={!!canManage && !!onDelete}
                onEditText={setEditText}
                onEditKeyDown={onEditKeyDown}
                onHover={() => setActiveIdx(i)}
                onPick={pick}
                onStartRename={startRename}
                onStartDelete={startDelete}
                onCommitRename={commitRename}
                onCancelRename={stopEditing}
              />
            ))}
            {actionKind && (
              <button
                id={`${baseId}-opt-${actionIdx}`}
                role="option"
                aria-selected={false}
                type="button"
                disabled={busy}
                onMouseEnter={() => setActiveIdx(actionIdx)}
                onClick={runAction}
                className={`flex w-full items-center px-3 py-2 text-left text-sm text-blue-700 border-t border-gray-100 disabled:opacity-50 ${TAP_MD} ${
                  hi === actionIdx ? 'bg-blue-50' : ''
                }`}
              >
                <span className="truncate">
                  {actionKind === 'add' ? `Add “${typed}”${noun ? ` as a new ${noun}` : ''}` : `Use “${typed}”`}
                </span>
              </button>
            )}
            {filtered.length > MAX_VISIBLE && (
              <p className="px-3 py-2 text-xs text-gray-400 border-t border-gray-100">
                Showing first {MAX_VISIBLE} — keep typing to narrow.
              </p>
            )}
          </div>
          {historyEnabled && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                closeMenu()
                setRecentOpen(true)
              }}
              className={`flex w-full items-center px-3 py-2 text-left text-sm text-gray-600 hover:bg-gray-50 border-t border-gray-100 disabled:opacity-50 ${TAP_MD}`}
            >
              Recent changes
            </button>
          )}
        </div>
      )}

      {showRequired && (
        <p id={requiredId} role="alert" className="mt-1 text-xs text-red-600">
          Please choose a {noun ?? 'value'}.
        </p>
      )}

      <ManageDialog
        state={dialog}
        options={items}
        usageLabel={usageLabel}
        pending={busy}
        canMerge={!!onRename}
        onCancel={() => setDialog(null)}
        onCloseAutoFocus={returnFocus}
        onConfirmRename={onConfirmRename}
        onConfirmDelete={onConfirmDelete}
        onMergeInto={onMergeInto}
      />

      {historyEnabled && onFetchChanges && (
        <RecentChangesDialog
          open={recentOpen}
          onOpenChange={setRecentOpen}
          title={`Recent changes to ${nounPlural ?? 'this list'}`}
          description={historyDescription}
          fetchChanges={onFetchChanges}
          undo={runUndo}
          refreshKey={historyTick}
          busy={busy}
          onCloseAutoFocus={returnFocus}
        />
      )}
    </div>
  )
}
