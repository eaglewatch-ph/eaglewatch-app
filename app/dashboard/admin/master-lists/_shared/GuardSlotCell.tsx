'use client'

import { useState, useTransition, useRef, useEffect, useMemo, useId } from 'react'
import { saveSlot, clearSlot, moveSlot, getRecentStarters, type RecentStarter } from './slot-actions'
import { useUndoRedo } from './UndoRedoProvider'
import { normalizePhone } from '@/lib/slot-linking/match-pure'
import type { GuardOption } from './guard-options-loader'
import { TAP_MD, TAP_ICON_MD, TAP_CELL_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { isInDisabledFieldset } from '@/lib/ui/fieldset-gate'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { toast } from 'sonner'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { guardNameLabel } from '@/lib/manpower/guard-name'
import { ArrowLeft, Check, Link2, Phone, Search, TriangleAlert, XIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

interface Props {
  detachmentId: string
  slotNumber: number
  guardName: string | null
  guardPhone: string | null
  employeeId: string | null
  isReliever: boolean
  guardOptions: GuardOption[]
  rowSpan?: number
  /** tile = renders as a <div> for mobile card layouts and opens a bottom sheet; cell = default <td>, opens a popover */
  mode?: 'cell' | 'tile'
  /** Draw "Saved as reliever here: <name>" instead of the slot box (place 5 of a store whose reliever cell the page does
   *  not show). `mode` still picks the sheet or the popover. */
  mark?: boolean
  /** The viewer may edit. Both editors are portals, which escape the page's <fieldset disabled>. */
  canEdit: boolean
  /** This store's place 5 is the one the page shows as the group reliever (relieverPlace). */
  canMoveToReliever: boolean
  /** The gated phone read failed: `guardPhone` is unknown, not empty. A slot that has a row then cannot be edited, cleared
   *  or moved (the compare-and-swap expectation would carry phone=null and answer 'stale'), and shows as occupied. */
  phonesFailed?: boolean
  /** A slot ROW exists (the page's map has an entry): the slot is filled even when no name, phone or link is readable (a phone-only
   *  slot whose phone is hidden from an SA of another client, #2448, or unreadable because the phone read failed). */
  slotExists?: boolean
}

export const PHONES_FAILED_EDIT_NOTICE = 'Phone numbers could not be loaded — refresh to edit'

// The box's button carries the content; in a table cell its ::after stretches it over the whole (also a tall or rowSpan) cell, so
// the click target and the focus ring are the box itself. The ring is inset: the table's scroll edge cannot cut it.
const CELL_BUTTON = 'block w-full cursor-[inherit] text-center outline-none after:absolute after:inset-0 focus-visible:after:ring-[3px] focus-visible:after:ring-inset focus-visible:after:ring-ring/50'
// One pickable guard in the editor's lists.
const PICK_ROW = 'w-full px-3 py-2 text-left outline-none transition-colors hover:bg-muted focus-visible:ring-[3px] focus-visible:ring-inset focus-visible:ring-ring/50'

export default function GuardSlotCell({
  detachmentId, slotNumber, guardName, guardPhone, employeeId, isReliever, guardOptions, rowSpan, mode = 'cell', phonesFailed = false,
  slotExists = false, mark = false, canEdit, canMoveToReliever,
}: Props) {
  const [open, setOpen] = useState(false)
  // Latched by the first open: a page holds hundreds of closed cells, so one never opened builds no editor, and one that
  // was keeps it through the sheet's close animation.
  const [opened, setOpened] = useState(false)
  const [isPending, startTransition] = useTransition()
  const [search, setSearch] = useState('')
  const [manualMode, setManualMode] = useState(false)
  const [name, setName] = useState(guardName ?? '')
  const [phone, setPhone] = useState(guardPhone ?? '')
  const [selectedId, setSelectedId] = useState<string | null>(employeeId)
  const [clearPhone, setClearPhone] = useState(false)
  // Who filed a Start here lately, for a vacant post's open editor. The counter names the opening an answer belongs to.
  const [recent, setRecent] = useState<RecentStarter[] | null>(null)
  const openingRef = useRef(0)
  const searchRef = useRef<HTMLInputElement>(null)
  const fieldId = useId()
  // The element the open popover hangs off (the cell or the mark).
  const anchorRef = useRef<HTMLElement>(null)
  // Neither editor has a Radix trigger, so the focus is given back to the box's button by hand.
  const focusRef = useRef<HTMLElement | null>(null)
  const outsideRef = useRef(false)
  const { recordOp } = useUndoRedo()
  const safeRefresh = useSafeRefresh()

  // Back from manual entry to the list. Not on the phone sheet: the keyboard would cover the list.
  useEffect(() => {
    if (open && !manualMode && mode === 'cell') searchRef.current?.focus()
  }, [open, manualMode, mode])

  const filtered = useMemo(() => {
    const q = search.toLowerCase().trim()
    if (!q) return guardOptions.slice(0, 20)
    return guardOptions.filter((g) =>
      g.full_name.toLowerCase().includes(q) ||
      (g.guard_code?.toLowerCase().includes(q)) ||
      (g.detachment_name?.toLowerCase().includes(q))
    ).slice(0, 20)
  }, [search, guardOptions])

  // Only guards the picker offers: nobody outside the viewer's list and no resigned guard. The server's newest-first order stays.
  const recentGuards = useMemo(() => {
    if (!recent?.length) return []
    const byId = new Map(guardOptions.map((g) => [g.id, g]))
    return recent.flatMap(({ guardId, lastStartAt }) => {
      const guard = byId.get(guardId)
      return guard ? [{ guard, lastStartAt }] : []
    }).slice(0, 5)
  }, [recent, guardOptions])

  // "This phone belongs to X" — a manually-typed number that matches a current
  // guard's contact number almost always means the encoder should link that
  // guard instead of leaving free text (a typed row is invisible to rosters and
  // exams). Gated on the open manual form so the ~1.1k grid cells never scan
  // the roster on page render.
  const phoneOwners = useMemo(() => {
    if (!open || !manualMode) return []
    const p = normalizePhone(phone)
    if (!p) return []
    return guardOptions.filter((g) => normalizePhone(g.phone) === p)
  }, [open, manualMode, phone, guardOptions])
  const phoneOwner = phoneOwners[0] ?? null

  function selectEmployee(g: GuardOption) {
    setSelectedId(g.id)
    setName(g.full_name)
    setPhone(g.phone ?? '')
    setManualMode(false)
  }

  // An extra on top of the list: a failed read shows no block and no toast. A later opening's answer is never overwritten.
  async function loadRecent(opening: number) {
    try {
      const starters = await getRecentStarters(detachmentId)
      if (opening === openingRef.current) setRecent(starters)
    } catch (e) {
      if (!isNextRedirect(e)) addBreadcrumbLazy('action.rejected', 'slot-cell:recent')
    }
  }

  function openPopover(e: React.MouseEvent<HTMLElement>) {
    const trigger = e.currentTarget
    // The editor is a portal: its clicks (the sheet's backdrop, Close) still bubble through React to the trigger, and
    // must not reopen it. Only a click on the trigger's own DOM counts.
    if (open || !canEdit || !trigger.contains(e.target as Node)) return
    // The trigger is a clickable <td>/<div>, which a <fieldset disabled> write
    // gate cannot reach — so a view-only admin would get an editor whose every
    // control is disabled. Stay closed instead, like the gate's own buttons.
    if (isInDisabledFieldset(trigger)) return
    if (editLocked) { toast.error(PHONES_FAILED_EDIT_NOTICE); return }
    setSearch('')
    setName(guardName ?? '')
    setPhone(guardPhone ?? '')
    setSelectedId(employeeId)
    setClearPhone(false)
    setManualMode(!employeeId && (!!guardName || !!guardPhone))
    anchorRef.current = trigger
    focusRef.current = trigger.matches('button') ? trigger : trigger.querySelector('button')
    outsideRef.current = false
    setOpened(true)
    setOpen(true)
    setRecent(null)
    const opening = ++openingRef.current
    // Read when a vacant post's box opens, never at render: a page holds ~1.1k cells.
    if (!hasValue) void loadRecent(opening)
  }

  // A rejected action must not escape the transition (React reports it as an uncaught error). On
  // failure the popover STAYS open so the typed input survives, and nothing is recorded for undo.
  async function reportFailure(e: unknown, verb: 'save' | 'clear' | 'move') {
    // Navigation is already under way: no toast.
    if (isNextRedirect(e)) return
    // The actions throw domain messages ("Forbidden: …"), but production redacts a thrown server error to a
    // boilerplate message with a `digest` (and it may have thrown after the write): never show the caught text, and
    // treat it like any other rejection.
    addBreadcrumbLazy('action.rejected', `slot-cell:${verb}`)
    // The write may have landed with only the response lost. The cell renders from props, so one refresh shows the
    // truth; the popover (and what was typed) stays open. Awaited inside the caller's transition so the buttons stay
    // locked until the (probed) refresh is decided; typed input is local state, so fresh props do not wipe it.
    const [Verb, done] = verb === 'save' ? ['Save', 'saved'] : verb === 'clear' ? ['Clear', 'cleared'] : ['Move', 'moved']
    toast.error(actionFailureText(e, maybeDoneText(Verb, done)))
    if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
  }

  function save() {
    const prev = { name: guardName, phone: guardPhone, employeeId }
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof saveSlot>>
      try {
        // The undo op records what the save PERSISTED (trimmed / the employee's canonical name and phone), which is
        // what the slot holds when undo / redo later compare it.
        // The cell's guard is the compare-and-swap expectation: a slot someone else changed since is not overwritten
        // (or, for a blank save, deleted).
        // Phone tri-state: unreadable phone (phonesFailed) -> undefined keeps it, a typed value sets it, "Clear phone" clears.
        const phoneArg = phonesFailed && !selectedId
          ? (clearPhone ? null : phone.trim() || undefined)
          : phone.trim() || null
        result = await saveSlot(detachmentId, slotNumber, name.trim() || null, phoneArg, selectedId, { expect: prev })
      } catch (e) {
        await reportFailure(e, 'save')
        return
      }
      // saveSlot revalidates the manpower paths on success: an owed refresh from an earlier rejection is covered.
      const owed = noteServerReached()
      if (result.status === 'rate_limited') {
        // The pick limit refused: a known answer, nothing was written. The popover stays open so the pick can be retried
        // after the wait; nothing changed, so no refresh of its own and nothing recorded for undo. A refresh an earlier
        // rejected save left owed was just cleared and nothing revalidated, so it runs here.
        toast.error(result.message)
        if (owed) await safeRefresh()
        return
      }
      if (result.status === 'stale') {
        // The slot changed since this cell rendered: nothing was written, so there is nothing to undo. The popover
        // closes (like Clear and Move): leaving the old form open invited a one-click retry that would overwrite the
        // new occupant (#2247).
        toast.error('This slot was updated — refreshed.')
        setOpen(false)
        await safeRefresh()
        return
      }
      // 'unchanged' = nothing was written (a blank save of an already-empty slot): nothing to undo.
      if (result.status !== 'unchanged') {
        recordOp({ kind: 'save', detId: detachmentId, slot: slotNumber, prev, next: result.persisted })
      }
      setOpen(false)
    })
  }

  function clear() {
    const prev = { name: guardName, phone: guardPhone, employeeId }
    startTransition(async () => {
      let status: Awaited<ReturnType<typeof clearSlot>>
      try {
        // The cell's guard is the compare-and-swap expectation: a slot someone else changed since is not deleted.
        status = await clearSlot(detachmentId, slotNumber, { expect: prev })
      } catch (e) {
        await reportFailure(e, 'clear')
        return
      }
      // clearSlot revalidates the manpower paths on success: an owed refresh from an earlier rejection is covered.
      noteServerReached()
      if (status === 'stale') {
        // The slot changed since this cell rendered: nothing was cleared, so there is nothing to undo.
        toast.error('This slot was updated — refreshed. Try the clear again.')
        setOpen(false)
        await safeRefresh()
        return
      }
      // 'unchanged' = the slot was already empty (someone else cleared or moved it): nothing was cleared, so there is
      // nothing to undo (Undo would otherwise put the guard back into a slot he was just moved out of).
      if (status === 'cleared') {
        recordOp({ kind: 'save', detId: detachmentId, slot: slotNumber, prev, next: { name: null, phone: null, employeeId: null } })
      }
      setName(''); setPhone(''); setSelectedId(null)
      setOpen(false)
    })
  }

  function doMove(to: number) {
    if (isEmptySlot) return
    // The guard this cell is showing is the compare-and-swap expectation: the database moves it only if the slot still
    // holds exactly this (verbatim, legacy blanks included). The destination is not checked: it is whoever is there now,
    // and the swap hands that guard back as `displaced` so undo can restore it.
    const guard = { name: guardName, phone: guardPhone, employeeId }
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof moveSlot>>
      try {
        result = await moveSlot(detachmentId, slotNumber, to, { src: guard })
      } catch (e) {
        await reportFailure(e, 'move')
        return
      }
      // moveSlot revalidates the manpower paths when it moved something: an owed refresh from an earlier rejection is
      // covered. A stale answer wrote and revalidated nothing, so it refreshes itself (below).
      const owed = noteServerReached()
      if (result.status === 'stale') {
        // The slot changed since this cell rendered: nothing moved, so there is nothing to undo.
        toast.error('This slot was updated — refreshed. Try the move again.')
        setOpen(false)
        await safeRefresh()
        return
      }
      if (result.status === 'moved') {
        recordOp({ kind: 'move', detId: detachmentId, from: slotNumber, to, guard, displaced: result.displaced })
      }
      setOpen(false)
      if (owed) await safeRefresh()
    })
  }

  const hasText = (v: string | null) => !!v && v.trim() !== ''
  // A slot ROW means filled, readable or not: the phone is unreadable when the phone read failed OR the viewer's scope hides it (#2448).
  const hasValue = hasText(guardName) || hasText(guardPhone) || slotExists || !!employeeId
  // A slot holding nothing has nothing to move (the database would answer 'stale' for an absent source).
  const isEmptySlot = guardName === null && guardPhone === null && employeeId === null && !slotExists
  // A filled slot with no readable name or phone: say the number is hidden rather than only "(no name)".
  const nameText = !hasText(guardName) && !hasText(guardPhone) && !employeeId && slotExists && !phonesFailed
    ? '(no name, number hidden)'
    : guardNameLabel(guardName)
  // A slot row whose phone could not be read: every write would carry phone=null as its expectation and be refused as
  // 'stale', so the cell is read-only until the page is refreshed. An absent slot has no phone to protect and stays editable.
  const editLocked = phonesFailed && hasValue
  const isLinked = !!employeeId
  const isUnlinked = hasValue && !isLinked
  // Colour = meaning: typed name = warning, linked (or an unreadable slot) = success, the reliever's = info, empty = plain.
  const toneCls = isUnlinked
    ? 'bg-warning-bg text-warning-fg'
    : !hasValue ? 'bg-card text-foreground'
      : isReliever ? 'bg-info-bg text-info-fg' : 'bg-success-bg text-success-fg'
  const hoverCls = hasValue ? 'hover:brightness-95' : 'hover:bg-muted'

  const heading = mark ? 'Saved as reliever here' : `Slot ${slotNumber}${isReliever ? ' — Group reliever' : ''}`

  // Spans only: a button takes phrasing content. The hidden words give the button its name (slot, then guard or "empty").
  const innerContent = (
    <>
      <span className="sr-only">{heading}: </span>
      {hasValue ? (
        <>
          <span className="flex items-center justify-center gap-1">
            <span className="min-w-0 break-words text-sm font-semibold leading-tight">{nameText}</span>
            {isLinked && <Link2 className="size-3 shrink-0" aria-hidden="true" />}
          </span>
          {guardPhone && <span className="mt-0.5 block font-mono text-xs">{guardPhone}</span>}
        </>
      ) : (
        <>
          <span aria-hidden="true" className="block text-lg text-muted-foreground">+</span>
          <span className="sr-only">empty</span>
        </>
      )}
    </>
  )

  // The sheet and the popover share the scrolling fields and the Save / Clear footer, which stays in view.
  const fields = opened && (
    <div className="min-h-24 overflow-y-auto overscroll-contain">
      {!manualMode ? (
        <div className="p-2">
          {/* Search */}
          <div className="relative mb-2">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
            <Input
              ref={searchRef}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search guards…"
              className={cn(TAP_MD, 'pl-8')}
            />
          </div>

          {!hasValue && !search.trim() && recentGuards.length > 0 && (
            <div role="group" aria-labelledby={`${fieldId}-recent`} className="mb-2">
              <p id={`${fieldId}-recent`} className="mb-1 text-xs font-medium text-muted-foreground">Reported here in the last 14 days</p>
              <div className="divide-y rounded-lg border">
                {recentGuards.map(({ guard, lastStartAt }) => (
                  <button
                    key={guard.id}
                    type="button"
                    onClick={() => selectEmployee(guard)}
                    className={cn(TAP_MD, PICK_ROW, selectedId === guard.id && 'bg-info-bg')}
                  >
                    <div className="break-words text-sm font-semibold text-foreground">{guard.full_name}</div>
                    <div className="text-xs text-muted-foreground">
                      {guard.guard_code && <span className="font-mono">#{guard.guard_code}</span>}
                      {guard.guard_code && <span className="mx-1">·</span>}
                      Last Start <PhtDateTime value={lastStartAt} preset="monthDay" />
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Guard list */}
          <div className="max-h-40 divide-y overflow-y-auto rounded-lg border">
            {filtered.length > 0 ? filtered.map((g) => (
              <button
                key={g.id}
                type="button"
                onClick={() => selectEmployee(g)}
                className={cn(TAP_MD, PICK_ROW, selectedId === g.id && 'bg-info-bg')}
              >
                <div className="break-words text-sm font-semibold text-foreground">{g.full_name}</div>
                {(g.guard_code || g.detachment_name) && (
                  <div className="text-xs text-muted-foreground">
                    {g.guard_code && <span className="font-mono">#{g.guard_code}</span>}
                    {g.guard_code && g.detachment_name && <span className="mx-1">·</span>}
                    {g.detachment_name}
                  </div>
                )}
              </button>
            )) : (
              <p className="px-3 py-3 text-center text-xs text-muted-foreground">No guards found</p>
            )}
          </div>

          {selectedId && (
            <div className="mt-2 flex items-center gap-1.5 rounded-lg border bg-info-bg px-2 py-1.5 text-info-fg">
              <Check className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 break-words text-xs font-medium">{name}</span>
            </div>
          )}

          <Button type="button" variant="ghost" size="sm" onClick={() => setManualMode(true)}
            className={cn(TAP_MD, 'mt-2 h-auto w-full whitespace-normal py-1 text-xs text-muted-foreground')}>
            Manual entry (guard not in system)
          </Button>
        </div>
      ) : (
        <div className="p-3">
          <label htmlFor={`${fieldId}-name`} className="mb-1 block text-xs font-medium text-muted-foreground">Name</label>
          <Input
            id={`${fieldId}-name`}
            value={name}
            onChange={(e) => { setName(e.target.value); setSelectedId(null) }}
            className={cn(TAP_MD, 'mb-2')}
          />
          <label htmlFor={`${fieldId}-phone`} className="mb-1 block text-xs font-medium text-muted-foreground">Phone</label>
          <Input
            id={`${fieldId}-phone`}
            value={phone}
            onChange={(e) => { setPhone(e.target.value); setClearPhone(false) }}
            placeholder={phonesFailed ? 'Phone unavailable — leave blank to keep' : undefined}
            className={cn(TAP_MD, 'mb-2')}
          />
          {phonesFailed && (
            <label className="mb-2 flex items-center gap-1.5 text-xs text-muted-foreground">
              <input type="checkbox" className={cn(TAP_MD, 'size-4 align-middle accent-primary')} checked={clearPhone} onChange={(e) => { setClearPhone(e.target.checked); if (e.target.checked) setPhone('') }} />
              Clear phone
            </label>
          )}
          {phoneOwner && phoneOwner.id !== selectedId && (
            <div className="mb-2 rounded-lg border bg-info-bg px-2 py-1.5 text-xs text-info-fg">
              <Phone className="mr-1 inline size-3 align-[-1px]" aria-hidden="true" />
              This number belongs to <span className="font-semibold">{phoneOwner.full_name}</span>
              {phoneOwner.guard_code && <span className="font-mono"> #{phoneOwner.guard_code}</span>}
              {phoneOwners.length > 1 && <span> (+{phoneOwners.length - 1} more with this number)</span>}
              {' — '}
              <Button type="button" variant="link" onClick={() => selectEmployee(phoneOwner)}
                className={cn(TAP_MD, 'h-auto p-0 text-xs text-link underline')}>
                link this guard
              </Button>
            </div>
          )}
          <p className="mb-2 rounded-lg border border-warning-border bg-warning-surface px-2 py-1.5 text-xs text-warning-fg">
            Typed names don&apos;t appear on rosters or exam pages — pick from the list if the guard has a record.
          </p>
          <Button type="button" variant="ghost" size="sm" onClick={() => { setManualMode(false); setSearch('') }}
            className={cn(TAP_MD, 'mb-1 w-full text-xs text-link')}>
            <ArrowLeft aria-hidden="true" /> Back to guard list
          </Button>
        </div>
      )}

      {/* Move to slot (only for a slot that holds a guard) */}
      {!isEmptySlot && (
        <div className="flex flex-wrap items-center gap-2 px-3 pb-2">
          <span className="text-xs text-muted-foreground">Move to:</span>
          {[1, 2, 3, 4, ...(canMoveToReliever ? [5] : [])].filter((n) => n !== slotNumber).map((n) => (
            <Button key={n} type="button" variant="outline" size="xs" disabled={isPending} onClick={() => doMove(n)}
              className={TAP_ICON_MD}>
              {n === 5 ? 'Reliever' : n}
            </Button>
          ))}
        </div>
      )}
    </div>
  )

  const actions = opened && (
    <div className="flex gap-2 border-t p-3">
      <Button type="button" size="sm" disabled={isPending} onClick={save} className={cn(TAP_MD, 'flex-1')}>
        {isPending ? 'Saving…' : 'Save'}
      </Button>
      <Button type="button" variant="outline" size="sm" disabled={isPending} onClick={clear} className={cn(TAP_MD, 'text-danger-fg')}>
        Clear
      </Button>
    </div>
  )

  // Focus the search on a laptop; on a phone focus the panel itself, so the keyboard does not cover the list.
  function focusEditor(e: Event) {
    e.preventDefault()
    const panel = e.currentTarget as HTMLElement
    const target = mode === 'cell' ? (searchRef.current ?? panel) : panel
    target.focus()
  }

  // A real button, so the box opens from the keyboard and sits under the page's <fieldset disabled> gate. Its click bubbles to
  // the box's onClick; the editor is its sibling, never inside it. A view-only viewer gets plain text instead: text inside a
  // button cannot be selected, and the phone number is there to be copied.
  const boxTitle = editLocked ? PHONES_FAILED_EDIT_NOTICE : isUnlinked ? 'Typed name — not linked to an employee record' : undefined
  const box = (className: string) => canEdit ? (
    <button type="button" aria-haspopup="dialog" className={cn(TAP_MD, className)} title={boxTitle} aria-disabled={editLocked || undefined}>
      {innerContent}
    </button>
  ) : (
    <span className={cn(TAP_MD, className)} title={boxTitle}>{innerContent}</span>
  )

  // After a click elsewhere the focus stays where that click put it.
  function returnFocus(e: Event) {
    e.preventDefault()
    if (!outsideRef.current) focusRef.current?.focus({ preventScroll: true })
  }

  // The popover is mounted only while open, the phone sheet only once the cell has been opened.
  const editor = !opened ? null : mode === 'tile' ? (
    <Sheet open={open && canEdit} onOpenChange={setOpen}>
      <SheetContent side="bottom" aria-describedby={undefined} onOpenAutoFocus={focusEditor} onCloseAutoFocus={returnFocus}
        className="max-h-[90dvh] gap-0 overflow-y-auto rounded-t-2xl text-left">
        <SheetHeader className="min-h-19 justify-center border-b pr-20">
          <SheetTitle>{heading}</SheetTitle>
        </SheetHeader>
        {fields}
        {actions}
      </SheetContent>
    </Sheet>
  ) : open && canEdit && (
    <Popover open onOpenChange={setOpen}>
      <PopoverAnchor virtualRef={anchorRef as React.RefObject<HTMLElement>} />
      {/* A tall reliever cell (rowSpan) has no room above or below: open beside it, where the panel can slide into view. */}
      <PopoverContent side={rowSpan && rowSpan > 1 ? 'left' : 'bottom'} align="start" collisionPadding={8}
        aria-label={heading} onOpenAutoFocus={focusEditor}
        // As before: only Escape, Close or an outside click closes it, so tabbing away never drops typed input.
        onFocusOutside={(e) => e.preventDefault()}
        // A press on the open box is not an outside click: closing would throw away what was typed (#752).
        onPointerDownOutside={(e) => {
          if (anchorRef.current?.contains(e.target as Node)) e.preventDefault()
          else outsideRef.current = true
        }}
        onCloseAutoFocus={returnFocus}
        className="flex max-h-(--radix-popover-content-available-height) flex-col overflow-y-auto rounded-xl p-0 text-left"
      >
        <div className="flex items-center justify-between gap-2 border-b py-1 pl-3 pr-1">
          <span className="min-w-0 break-words text-sm font-semibold text-foreground">{heading}</span>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Close" onClick={() => setOpen(false)} className={TAP_ICON_MD}>
            <XIcon aria-hidden="true" />
          </Button>
        </div>
        {fields}
        {actions}
      </PopoverContent>
    </Popover>
  )

  if (mark) {
    const look = 'inline-flex max-w-full items-center gap-1 rounded-md border border-warning-border bg-warning-surface px-2 py-1 text-left text-xs font-semibold text-warning-fg-strong'
    const label = (
      <>
        <TriangleAlert className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 break-words">Saved as reliever here: {nameText}</span>
      </>
    )
    if (!canEdit) return <span className={look}>{label}</span>
    return (
      <button type="button" className={cn(TAP_MD, look, 'outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50', editLocked && 'cursor-not-allowed opacity-80')}
        onClick={openPopover} title={editLocked ? PHONES_FAILED_EDIT_NOTICE : undefined} aria-disabled={editLocked || undefined}>
        {label}
        {editor}
      </button>
    )
  }

  if (mode === 'tile') {
    return (
      <div
        className={cn('relative flex min-h-[56px] flex-col rounded-lg border text-center transition-colors active:opacity-70', toneCls,
          editLocked ? 'cursor-not-allowed opacity-80' : 'cursor-pointer')}
        onClick={openPopover}
      >
        {box('flex w-full flex-1 cursor-[inherit] flex-col items-center justify-center rounded-lg px-2 py-2 outline-none focus-visible:ring-[3px] focus-visible:ring-inset focus-visible:ring-ring/50')}
        {editor}
      </div>
    )
  }

  return (
    // `TAP_CELL_MD` is INERT here: `mode="cell"` (the default) is only used
    // inside the `hidden md:block` desktop table at all three call sites
    // (stores/page.tsx, mcdonalds/manpower, planet-sports/manpower), and the
    // phone always gets `mode="tile"` instead (see the div above) — so below
    // `md` there is no cell to size, and from `md` up it reverts to `h-auto`.
    // It carries the constant rather than a a desktop-only opt-out marker for the
    // reason spelled out in RankedSection.tsx's SortHeader: that claim has
    // shipped FALSE twice (#1004, #1009). If a fourth call site ever renders
    // `mode="cell"` below `md`, it is 44px on the day that lands.
    <td
      className={cn(TAP_CELL_MD, 'relative border px-3 py-2 text-center transition-colors', toneCls, hoverCls,
        editLocked ? 'cursor-not-allowed opacity-80' : 'cursor-pointer')}
      onClick={openPopover}
      rowSpan={rowSpan}
    >
      {box(canEdit ? CELL_BUTTON : 'block w-full')}
      {editor}
    </td>
  )
}
