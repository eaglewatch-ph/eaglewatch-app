'use client'

import { useState, useTransition, useRef, useId } from 'react'
import { TriangleAlert } from 'lucide-react'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { saveDutyShift } from './duty-actions'
import { formatTime12, addHoursToTime, dutyWindowError, fmtHrs, isDutyIdofDrift, driftTipText, toShownLine, type DriftIdofRow, type WindowSource } from './duty-utils'
import { matchIdofHours } from '@/app/dashboard/admin/clients/detachments/[id]/idofs/actions'
import { TAP_MD, TAP_CELL_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { isInDisabledFieldset } from '@/lib/ui/fieldset-gate'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { useToday } from '@/lib/datetime/today-context'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

export interface ResolveContext {
  detachmentId: string
  detachmentName: string
  shift: 'ds' | 'ns'
  windowStart: string | null       // explicit window start; null disables the reverse option
  windowHours: number              // N — the duty-window length
  // M — the authorized IDOF hours. Callers pass `win.<shift>.idofHours ?? 0`;
  // the 0 is only a type coercion, never displayed: this ctx is consumed solely
  // when drift is true, and isDutyIdofDrift() already requires idofHours != null.
  idofHours: number                // representative (smallest) rate; used only by the single-rate window reshape
  idofRates: number[]              // distinct contributing rates — drives the multi-rate guard + tooltip
  idofRows: DriftIdofRow[]
}

// The button that carries a clickable cell's content; its ::after stretches it (click target and inset focus ring) over the cell.
const CELL_BUTTON = 'block w-full cursor-[inherit] outline-none after:absolute after:inset-0 focus-visible:after:ring-[3px] focus-visible:after:ring-inset focus-visible:after:ring-ring/50'

function DutyShiftCell({
  detachmentId, shift, start, end, derivedLabel, canEdit,
}: {
  detachmentId: string
  shift: 'ds' | 'ns'
  start: string | null
  end: string | null
  derivedLabel: string
  /** The viewer may edit. The editor is a portal, which escapes the page's <fieldset disabled>. */
  canEdit: boolean
}) {
  const [open, setOpen] = useState(false)
  const [sVal, setSVal] = useState(start ?? '')
  const [eVal, setEVal] = useState(end ?? '')
  const [err, setErr] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  const fieldId = useId()
  // The editor has no Radix trigger: it hangs off the cell and gives the focus back to the cell's button itself.
  const cellRef = useRef<HTMLTableCellElement>(null)
  const boxRef = useRef<HTMLButtonElement>(null)
  const outsideRef = useRef(false)
  const safeRefresh = useSafeRefresh()
  // The window a rejected save tried to write. Once the refreshed stored window equals it, the save did land: the popover closes
  // and the retry prompt goes, so a retry cannot re-send the shift-change notice.
  const [attempt, setAttempt] = useState<{ s: string; e: string } | null>(null)
  const hhmm = (t: string | null | undefined) => (t ?? '').slice(0, 5)
  // Confirmed by the refresh: reset the editor state (close it, drop the attempt and the error) in the same render pass, so a later
  // click or start/end change never shows the stale prompt. The fields take the confirmed window (empty after a Clear).
  if (attempt !== null && hhmm(start) === attempt.s && hhmm(end) === attempt.e) {
    setSVal(attempt.s)
    setEVal(attempt.e)
    setAttempt(null)
    setErr(null)
    setOpen(false)
  }

  // Save and Clear are the same write (Clear = an empty window), so they share the rejection handling.
  const write = (verb: 'save' | 'clear', s: string, e: string) => startTransition(async () => {
    setErr(null)
    setAttempt(null)
    try {
      await saveDutyShift(detachmentId, shift, s || null, e || null)
    } catch (rejection) {
      addBreadcrumbLazy('action.rejected', `duty-cells:${verb}`)
      setErr(actionFailureText(rejection, verb === 'save' ? maybeDoneText('Save', 'saved') : maybeDoneText('Clear', 'cleared')))
      // A rejection can follow a committed write (response lost): re-read once so the cell shows the stored window. Awaited inside
      // the transition (startTransition) so the buttons stay locked until the refreshed rows land.
      if (!isSignedOutRejection(rejection)) {
        if (hhmm(s) !== hhmm(start) || hhmm(e) !== hhmm(end)) setAttempt({ s: hhmm(s), e: hhmm(e) })
        await safeRefresh({ startTransition })
      }
      return
    }
    setSVal(s)
    setEVal(e)
    setOpen(false)
  })
  const save = () => {
    // 12 h cap (owner rule 2026-12-04): shown inline, nothing is sent.
    const windowErr = dutyWindowError(sVal || null, eVal || null)
    if (windowErr) { setErr(windowErr); return }
    write('save', sVal, eVal)
  }
  const clear = () => write('clear', '', '')

  const display = start && end
    ? `${formatTime12(start)} - ${formatTime12(end)}`
    : (derivedLabel && derivedLabel !== '—' ? derivedLabel : '—')

  const shiftName = shift === 'ds' ? 'Day shift' : 'Night shift'

  return (
    // DutyDsCell/DutyNsCell render only inside the `hidden md:block` desktop
    // table at all three call sites (this page's stores/page.tsx,
    // mcdonalds/manpower, planet-sports/manpower); the phone gets
    // DutyHoursBadge's own trigger below instead.
    // So `TAP_CELL_MD` here — and `TAP_MD` on the popover's four controls
    // below — is INERT in both halves: below `md` there is no cell to size,
    // and from `md` up it reverts to `h-auto`. It carries the constant rather
    // than a a desktop-only opt-out marker because that claim has shipped FALSE twice
    // (#1004, #1009) — see RankedSection.tsx's SortHeader. If a fourth call
    // site renders this cell below `md`, it is 44px on the day that lands.
    <td ref={cellRef} className={cn(TAP_CELL_MD, 'relative cursor-pointer whitespace-nowrap border px-3 py-2 text-center text-sm text-foreground hover:bg-muted')}
      // A <fieldset disabled> write gate cannot reach this clickable <td>, so
      // a view-only admin would get an editor with every control disabled.
      // The editor's own clicks bubble here through React from its portal: only the cell's DOM counts.
      onClick={(e) => {
        if (open || !canEdit || !e.currentTarget.contains(e.target as Node) || isInDisabledFieldset(e.currentTarget)) return
        outsideRef.current = false
        setOpen(true)
      }}>
      <button ref={boxRef} type="button" aria-haspopup="dialog" className={cn(TAP_MD, CELL_BUTTON, 'font-medium')}>
        <span className="sr-only">{shiftName}: </span>
        {display}
      </button>

      {open && canEdit && (
        <Popover open onOpenChange={setOpen}>
          <PopoverAnchor virtualRef={cellRef as React.RefObject<HTMLElement>} />
          <PopoverContent align="start" collisionPadding={8} aria-label={shiftName}
            // Only Escape or an outside click closes it, so tabbing away never drops typed times.
            onFocusOutside={(e) => e.preventDefault()}
            onPointerDownOutside={() => { outsideRef.current = true }}
            onCloseAutoFocus={(e) => { e.preventDefault(); if (!outsideRef.current) boxRef.current?.focus({ preventScroll: true }) }}
            className="max-h-(--radix-popover-content-available-height) w-64 overflow-y-auto rounded-xl p-3 text-left">
          <div className="mb-2 text-sm font-semibold">{shiftName}</div>
          <label htmlFor={`${fieldId}-start`} className="mb-1 block text-xs text-muted-foreground">Start</label>
          <Input id={`${fieldId}-start`} type="time" value={sVal} onChange={(e) => { setSVal(e.target.value); setErr(null); setAttempt(null) }}
            className={cn(TAP_MD, 'mb-2')} />
          <label htmlFor={`${fieldId}-end`} className="mb-1 block text-xs text-muted-foreground">End</label>
          <Input id={`${fieldId}-end`} type="time" value={eVal} onChange={(e) => { setEVal(e.target.value); setErr(null); setAttempt(null) }}
            className={cn(TAP_MD, 'mb-3')} />
          {err && <p role="alert" className="mb-2 whitespace-normal text-xs text-danger-fg">{err}</p>}
          <div className="flex gap-2">
            <Button type="button" size="sm" disabled={isPending} onClick={save} className={cn(TAP_MD, 'flex-1')}>
              {isPending ? 'Saving…' : 'Save'}
            </Button>
            <Button type="button" variant="outline" size="sm" disabled={isPending} onClick={clear} className={cn(TAP_MD, 'text-danger-fg')}>
              Clear
            </Button>
          </div>
          </PopoverContent>
        </Popover>
      )}
    </td>
  )
}

export function DutyDsCell(props: React.ComponentProps<typeof DutyShiftCell>) {
  return <DutyShiftCell {...props} shift="ds" />
}
export function DutyNsCell(props: React.ComponentProps<typeof DutyShiftCell>) {
  return <DutyShiftCell {...props} shift="ns" />
}

export function DutyHoursDisplay({
  hours, idofRates, source, resolve, canMatchIdof = false, canEditWindow = false, canEditMasterLists = true,
}: {
  hours: number
  idofRates?: number[]
  source?: WindowSource
  resolve?: ResolveContext
  canMatchIdof?: boolean
  canEditWindow?: boolean
  // Classification gate for the ResolveDriftPopover trigger. It renders via
  // createPortal(document.body), which escapes any wrapping <fieldset
  // disabled>, so callers on a master-lists-restricted surface must pass
  // this explicitly rather than relying on the surrounding disabled region.
  // Defaults to true (permissive) so the six renderers that don't pass it
  // (all inside the section, or dormant) are unchanged.
  canEditMasterLists?: boolean
}) {
  // Q1 (locked): the Hrs cell is marked (the warning colour and icon) ONLY on duty↔IDOF drift — this
  // deliberately REPLACES the old `hours < 12` short-hours yellow (a crude
  // proxy that flagged ~28 stores; only ~13 actually drift). Drift is the real
  // signal, and this keeps the desktop cell consistent with the mobile badge.
  const drift = isDutyIdofDrift(source, hours, idofRates ?? [])
  // A multi-rate shift can only be resolved via the per-row IDOF direction
  // (one window can't represent two rates). So a window-only editor (e.g. an
  // SA without IDOF write) gets NO resolve affordance on a multi-rate drift —
  // the cell still shows the drift signal + tooltip, just no dead popover.
  const canResolve = canEditMasterLists && drift && !!resolve && (canMatchIdof || (canEditWindow && (idofRates?.length ?? 0) === 1))
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLTableCellElement | null>(null)
  const boxRef = useRef<HTMLButtonElement>(null)
  const tip = drift ? driftTipText(hours, idofRates ?? []) : undefined
  const value = (
    <span className="inline-flex items-center gap-1 justify-center">
      {hours > 0 ? fmtHrs(hours) : '—'}
      {drift && <TriangleAlert className="size-3.5 shrink-0" aria-hidden="true" />}
    </span>
  )
  return (
    // `TAP_CELL_MD` is INERT here: DutyHoursDisplay renders only inside the
    // `hidden md:block` desktop table (same three call sites as DutyDsCell),
    // and the phone gets DutyHoursBadge's own trigger button below instead,
    // whose shared ResolveDriftPopover controls ARE sized (TAP_MD /
    // TAP_SLOP_FIXED_MD). Below `md` there is no cell to size; from `md` up it
    // reverts to `h-auto`. Constant rather than a desktop-only opt-out marker — see
    // the trigger cell above and RankedSection.tsx's SortHeader.
    <td
      ref={triggerRef}
      className={cn(TAP_CELL_MD, 'relative border px-3 py-2 text-center text-base font-bold', drift ? 'bg-warning-bg text-warning-fg' : 'text-foreground', canResolve && 'cursor-pointer hover:brightness-95')}
      title={tip}
      // The panel's clicks (Cancel) bubble here through React from its portal and must not reopen it.
      onClick={canResolve ? (e) => { if (e.currentTarget.contains(e.target as Node)) setOpen(true) } : undefined}
    >
      {canResolve && resolve ? (
        <button ref={boxRef} type="button" aria-haspopup="dialog" className={cn(TAP_MD, CELL_BUTTON)}>
          <span className="sr-only">Resolve {resolve.shift === 'ds' ? 'day' : 'night'} shift hours: </span>
          {value}
        </button>
      ) : value}
      {canResolve && open && resolve && (
        <ResolveDriftPopover ctx={resolve} canMatchIdof={canMatchIdof} canEditWindow={canEditWindow}
          anchorRef={triggerRef as React.RefObject<HTMLElement | null>} focusRef={boxRef} onClose={() => setOpen(false)} />
      )}
    </td>
  )
}

function ResolveDriftPopover({
  ctx, canMatchIdof, canEditWindow, anchorRef, focusRef, onClose,
}: {
  ctx: ResolveContext
  canMatchIdof: boolean
  canEditWindow: boolean
  anchorRef: React.RefObject<HTMLElement | null>
  /** Gets the focus back on close (not after a click elsewhere). */
  focusRef: React.RefObject<HTMLButtonElement | null>
  onClose: () => void
}) {
  const outsideRef = useRef(false)
  const radioName = useId()   // unique per popover — the table renders many drift rows
  const canReshapeWindow = ctx.idofRates.length === 1
  const windowOption = canEditWindow && canReshapeWindow
  const [dir, setDir] = useState<'window' | 'idof'>(windowOption ? 'window' : 'idof')
  const [checked, setChecked] = useState<Record<string, boolean>>(
    () => Object.fromEntries(ctx.idofRows.map((r) => [r.id, true])),
  )
  const [reason, setReason] = useState('')
  const [fromDate, setFromDate] = useState('') // no default: the admin says when the new hours began
  const [err, setErr] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  const today = useToday()
  const dateId = useId()
  const safeRefresh = useSafeRefresh()

  const newEnd = ctx.windowStart ? addHoursToTime(ctx.windowStart, ctx.idofHours) : null
  const selected = ctx.idofRows.filter((r) => checked[r.id])
  const dateProblem = !fromDate ? 'Pick the date the new hours start on to save.'
    : fromDate > today ? 'Pick today or an earlier date to save.' : null
  const blockedByDate = dir === 'idof' && dateProblem !== null
  const shiftLabel = ctx.shift === 'ds' ? 'Day shift' : 'Night shift'

  const submit = () => startTransition(async () => {
    setErr(null)
    try {
      if (dir === 'window') {
        if (!ctx.windowStart || !newEnd) { setErr('No window start to adjust.'); return }
        const windowErr = dutyWindowError(ctx.windowStart, newEnd)
        if (windowErr) { setErr(windowErr); return }
        await saveDutyShift(ctx.detachmentId, ctx.shift, ctx.windowStart, newEnd, { reconciled: true })
      } else {
        if (!selected.length) { setErr('Select at least one IDOF row.'); return }
        const res = await matchIdofHours({
          detachmentId: ctx.detachmentId, shift: ctx.shift,
          lines: selected.map(toShownLine), fromDate, newHours: ctx.windowHours, reason: reason || undefined,
        })
        if (res.error) { setErr(res.error); return }
        if (res.unchanged) { setErr('Nothing to change: the ticked lines already have these hours.'); return }
      }
    } catch (e) {
      // Both writes can throw on a network/runtime failure; surface a short
      // message instead of an unhandled rejection (CLAUDE.md §7). The write may
      // have landed with only the response lost, so re-read once.
      addBreadcrumbLazy('action.rejected', 'duty-cells:resolve')
      setErr(actionFailureText(e, maybeDoneText('Save', 'saved')))
      if (!isSignedOutRejection(e)) await safeRefresh({ startTransition })
      return
    }
    onClose()
  })

  // A portal, so no table or card can clip it or paint over it; it flips above and stays in the viewport by itself.
  return (
    <Popover open onOpenChange={(next) => { if (!next && !isPending) onClose() }}>
    <PopoverAnchor virtualRef={anchorRef as React.RefObject<HTMLElement>} />
    <PopoverContent align="end" collisionPadding={8} aria-label={`Resolve drift · ${shiftLabel}`}
      onFocusOutside={(e) => e.preventDefault()}
      onPointerDownOutside={(e) => {
        // The cell or badge it hangs off reopens it anyway: leave it (and what was ticked) as it is.
        if (anchorRef.current?.contains(e.target as Node)) e.preventDefault()
        else outsideRef.current = true
      }}
      onCloseAutoFocus={(e) => { e.preventDefault(); if (!outsideRef.current) focusRef.current?.focus({ preventScroll: true }) }}
      className="max-h-(--radix-popover-content-available-height) w-80 max-w-[calc(100vw-16px)] overflow-y-auto rounded-xl p-3 text-left font-normal"
    >
      <div className="text-sm font-semibold">Resolve drift · {shiftLabel}</div>
      <div className="mt-1 text-xs text-muted-foreground">
        Duty window <b className="text-foreground">{fmtHrs(ctx.windowHours)}h</b> ≠ authorized IDOF <b className="text-foreground">{ctx.idofRates.map((r) => `${fmtHrs(r)}h`).join(', ')}</b>. Pick the correct side:
      </div>

      {windowOption && (
        <label className={cn('mt-2 flex cursor-pointer items-start gap-2 rounded-md border p-2 text-xs', dir === 'window' && 'border-info-fg/40 bg-info-bg')}>
          {/* tap-ok: wrapped by this label's own multi-line p-2 card (title +
              description, comfortably >44px tall) — the whole card is the tap
              target, not the 16px dot */}
          <input type="radio" name={radioName} checked={dir === 'window'} onChange={() => setDir('window')} className="mt-0.5 accent-primary" />
          <span>
            <b>Set duty window → {fmtHrs(ctx.idofHours)}h</b>
            <span className="block text-muted-foreground">
              {ctx.windowStart && newEnd
                ? `${formatTime12(ctx.windowStart)} – ${formatTime12(newEnd)} (keeps the start)`
                : 'No explicit window to adjust.'}
            </span>
          </span>
        </label>
      )}
      {canEditWindow && !canReshapeWindow && (
        <div className="mt-2 rounded-md border p-2 text-xs text-muted-foreground">
          Multiple IDOF rates ({ctx.idofRates.map((r) => `${fmtHrs(r)}h`).join(', ')}) — one duty window can&apos;t match them. Use <b>Set IDOF → {fmtHrs(ctx.windowHours)}h</b> below, or split the window manually.
        </div>
      )}

      {canMatchIdof && (
        <label className={cn('mt-2 flex cursor-pointer items-start gap-2 rounded-md border p-2 text-xs', dir === 'idof' && 'border-warning-border bg-warning-surface')}>
          {/* tap-ok: wrapped by this label's own multi-line p-2 card (title +
              description, comfortably >44px tall) — the whole card is the tap
              target, not the 16px dot */}
          <input type="radio" name={radioName} checked={dir === 'idof'} onChange={() => setDir('idof')} className="mt-0.5 accent-primary" />
          <span className="w-full">
            <b>Set IDOF → {fmtHrs(ctx.windowHours)}h</b> <span className="text-xs font-semibold text-danger-fg">signed record</span>
            <span className="block text-muted-foreground">Written to the audit log; changes billing &amp; deviation.</span>
            {dir === 'idof' && ctx.idofRows.map((r) => (
              <label key={r.id} className={cn(TAP_MD, 'mt-1 flex items-center gap-1.5 text-xs text-foreground')}>
                {/* tap-ok: native checkbox wrapped by this <label>, which
                    carries TAP_MD — the label IS the 44px row */}
                <input type="checkbox" className="accent-primary" checked={!!checked[r.id]} onChange={(e) => setChecked((c) => ({ ...c, [r.id]: e.target.checked }))} />
                IDOF #{r.idofNumber ?? '—'} · {fmtHrs(r.currentHours)}h → {fmtHrs(ctx.windowHours)}h
              </label>
            ))}
          </span>
        </label>
      )}

      {dir === 'idof' && (
        <div className="mt-2">
          <label htmlFor={dateId} className="mb-1 block text-xs font-semibold">New hours start on</label>
          <Input
            id={dateId} type="date" required max={today} value={fromDate}
            onChange={(e) => { setFromDate(e.target.value); setErr(null) }}
            aria-describedby={`${dateId}-help`} className={cn(TAP_MD, 'md:text-xs')}
          />
          <div id={`${dateId}-help`} className="mt-1 text-xs text-muted-foreground">
            {dateProblem && <p className="text-warning-fg">{dateProblem}</p>}
            <p>Before this date, each line keeps its old hours.</p>
            {selected.some((r) => r.bothShifts) && <p>A ticked line covers day and night, so both shifts change.</p>}
          </div>
        </div>
      )}
      {dir === 'idof' && (
        <Input
          value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (optional)"
          className={cn(TAP_MD, 'mt-2 md:text-xs')}
        />
      )}
      {err && <div role="alert" className="mt-2 text-xs text-danger-fg">{err}</div>}
      <div className="mt-3 flex gap-2">
        <Button type="button" size="sm" disabled={isPending || blockedByDate} onClick={submit} className={cn(TAP_MD, 'flex-1')}>
          {isPending ? 'Saving…' : 'Confirm'}
        </Button>
        <Button type="button" variant="outline" size="sm" disabled={isPending} onClick={onClose} className={TAP_MD}>
          Cancel
        </Button>
      </div>
    </PopoverContent>
    </Popover>
  )
}

/** Inline (span-based) Hrs badge for the mobile manpower cards — same drift
 *  mark + resolve popover as the desktop DutyHoursDisplay cell. */
export function DutyHoursBadge({
  hours, idofRates, source, resolve, canMatchIdof = false, canEditWindow = false, canEditMasterLists = true,
}: {
  hours: number
  idofRates?: number[]
  source?: WindowSource
  resolve?: ResolveContext
  canMatchIdof?: boolean
  canEditWindow?: boolean
  // See DutyHoursDisplay — same portal-escape reasoning, same default.
  canEditMasterLists?: boolean
}) {
  // Hooks must run unconditionally — keep these above any early return.
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  if (hours <= 0) return null
  const drift = isDutyIdofDrift(source, hours, idofRates ?? [])
  // A multi-rate shift can only be resolved via the per-row IDOF direction
  // (one window can't represent two rates). So a window-only editor (e.g. an
  // SA without IDOF write) gets NO resolve affordance on a multi-rate drift —
  // the cell still shows the drift signal + tooltip, just no dead popover.
  const canResolve = canEditMasterLists && drift && !!resolve && (canMatchIdof || (canEditWindow && (idofRates?.length ?? 0) === 1))
  const tip = drift ? driftTipText(hours, idofRates ?? []) : undefined
  return (
    <span className="ml-auto">
      <button
        ref={triggerRef}
        type="button"
        title={tip}
        onClick={canResolve ? () => setOpen(true) : undefined}
        className={cn(TAP_MD, 'inline-flex items-center gap-1 rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50',
          drift ? 'bg-warning-bg px-1.5 font-semibold text-warning-fg' : 'text-muted-foreground', canResolve ? 'cursor-pointer' : 'cursor-default')}
      >
        {fmtHrs(hours)}h{drift && <TriangleAlert className="size-3 shrink-0" aria-hidden="true" />}
      </button>
      {canResolve && open && resolve && (
        <ResolveDriftPopover ctx={resolve} canMatchIdof={canMatchIdof} canEditWindow={canEditWindow}
          anchorRef={triggerRef} focusRef={triggerRef} onClose={() => setOpen(false)} />
      )}
    </span>
  )
}
