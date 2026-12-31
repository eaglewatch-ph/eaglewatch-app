'use client'

import { useState, useTransition, useRef, useEffect, useLayoutEffect, useId } from 'react'
import { createPortal } from 'react-dom'
import { saveDutyShift } from './duty-actions'
import { formatTime12, addHoursToTime, dutyWindowError, fmtHrs, isDutyIdofDrift, driftTipText, type WindowSource } from './duty-utils'
import { matchIdofHours } from '@/app/dashboard/admin/clients/detachments/[id]/idofs/actions'
import { TAP_MD, TAP_CELL_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { isInDisabledFieldset } from '@/lib/ui/fieldset-gate'
import { actionFailureText, failedText, maybeDoneText } from '@/lib/ui/failure-text'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

// Close on outside click + Escape — the same pair ResolveDriftPopover below
// handles; the shift popover has no Close button of its own.
function useClickOutside(open: boolean, onClose: () => void) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('mousedown', handler)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', handler)
      document.removeEventListener('keydown', onKey)
    }
  }, [open, onClose])
  return ref
}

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
  idofRows: { id: string; idofNumber: string | null; currentHours: number }[]
}

// The button that carries a clickable cell's content; its ::after stretches it (click target and inset focus ring) over the cell.
const CELL_BUTTON = 'block w-full cursor-[inherit] outline-none after:absolute after:inset-0 focus-visible:after:ring-[3px] focus-visible:after:ring-inset focus-visible:after:ring-ring/50'

function DutyShiftCell({
  detachmentId, shift, start, end, derivedLabel,
}: {
  detachmentId: string
  shift: 'ds' | 'ns'
  start: string | null
  end: string | null
  derivedLabel: string
}) {
  const [open, setOpen] = useState(false)
  const [sVal, setSVal] = useState(start ?? '')
  const [eVal, setEVal] = useState(end ?? '')
  const [err, setErr] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  const popRef = useClickOutside(open, () => setOpen(false))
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
    <td className={cn(TAP_CELL_MD, 'px-3 py-2 border border-gray-300 text-sm text-gray-900 whitespace-nowrap text-center relative cursor-pointer hover:bg-slate-100')}
      // A <fieldset disabled> write gate cannot reach this clickable <td>, so
      // a view-only admin would get an editor with every control disabled.
      onClick={(e) => { if (!open && !isInDisabledFieldset(e.currentTarget)) setOpen(true) }}>
      <button type="button" aria-haspopup="dialog" className={cn(TAP_MD, CELL_BUTTON, 'font-medium')}>
        <span className="sr-only">{shift === 'ds' ? 'Day shift' : 'Night shift'}: </span>
        {display}
      </button>

      {open && (
        <div ref={popRef} onClick={(e) => e.stopPropagation()}
          className="absolute z-20 left-0 top-full mt-1 w-64 bg-white rounded-lg shadow-xl border border-gray-200 p-3 text-left">
          <div className="text-xs font-semibold text-gray-700 mb-2 uppercase">
            {shift === 'ds' ? 'Day Shift' : 'Night Shift'}
          </div>
          <label className="block text-xs text-gray-500 mb-1">Start</label>
          <input type="time" value={sVal} onChange={(e) => { setSVal(e.target.value); setErr(null); setAttempt(null) }}
            className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1 text-base md:text-sm mb-2')} />
          <label className="block text-xs text-gray-500 mb-1">End</label>
          <input type="time" value={eVal} onChange={(e) => { setEVal(e.target.value); setErr(null); setAttempt(null) }}
            className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1 text-base md:text-sm mb-3')} />
          {err && <p role="alert" className="text-xs text-red-700 mb-2">{err}</p>}
          <div className="flex gap-2">
            <button type="button" disabled={isPending} onClick={save}
              className={cn(TAP_MD, 'flex-1 text-xs bg-blue-600 text-white rounded px-2 py-1 hover:bg-blue-700 disabled:opacity-50')}>
              {isPending ? 'Saving…' : 'Save'}
            </button>
            <button type="button" disabled={isPending} onClick={clear}
              className={cn(TAP_MD, 'text-xs bg-red-50 text-red-600 rounded px-2 py-1 hover:bg-red-100')}>
              Clear
            </button>
          </div>
        </div>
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
  // Q1 (locked): the Hrs cell is yellow ONLY on duty↔IDOF drift — this
  // deliberately REPLACES the old `hours < 12` short-hours yellow (a crude
  // proxy that flagged ~28 stores; only ~13 actually drift). Drift is the real
  // signal, and this keeps the desktop cell consistent with the mobile badge.
  const drift = isDutyIdofDrift(source, hours, idofRates ?? [])
  // A multi-rate shift can only be resolved via the per-row IDOF direction
  // (one window can't represent two rates). So a window-only editor (e.g. an
  // SA without IDOF write) gets NO resolve affordance on a multi-rate drift —
  // the cell still shows the yellow drift signal + tooltip, just no dead popover.
  const canResolve = canEditMasterLists && drift && !!resolve && (canMatchIdof || (canEditWindow && (idofRates?.length ?? 0) === 1))
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLTableCellElement | null>(null)
  const tip = drift ? driftTipText(hours, idofRates ?? []) : undefined
  const value = (
    <span className="inline-flex items-center gap-1 justify-center">
      {hours > 0 ? fmtHrs(hours) : '—'}
      {drift && <span aria-hidden className="text-[11px] leading-none">⚠</span>}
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
      className={cn(TAP_CELL_MD, `px-3 py-2 text-center border border-gray-300 text-base font-bold relative ${drift ? 'bg-yellow-300 text-yellow-900' : 'text-gray-900'} ${canResolve ? 'cursor-pointer hover:brightness-95' : ''}`)}
      title={tip}
      onClick={canResolve ? () => setOpen(true) : undefined}
    >
      {canResolve && resolve ? (
        <button type="button" aria-haspopup="dialog" className={cn(TAP_MD, CELL_BUTTON)}>
          <span className="sr-only">Resolve {resolve.shift === 'ds' ? 'day' : 'night'} shift hours: </span>
          {value}
        </button>
      ) : value}
      {canResolve && open && resolve && (
        <ResolveDriftPopover ctx={resolve} canMatchIdof={canMatchIdof} canEditWindow={canEditWindow}
          triggerRef={triggerRef as React.RefObject<HTMLElement | null>} onClose={() => setOpen(false)} />
      )}
    </td>
  )
}

function ResolveDriftPopover({
  ctx, canMatchIdof, canEditWindow, triggerRef, onClose,
}: {
  ctx: ResolveContext
  canMatchIdof: boolean
  canEditWindow: boolean
  triggerRef: React.RefObject<HTMLElement | null>
  onClose: () => void
}) {
  const menuRef = useRef<HTMLDivElement | null>(null)
  const radioName = useId()   // unique per popover — the table renders many drift rows
  const canReshapeWindow = ctx.idofRates.length === 1
  const windowOption = canEditWindow && canReshapeWindow
  const [dir, setDir] = useState<'window' | 'idof'>(windowOption ? 'window' : 'idof')
  const [checked, setChecked] = useState<Record<string, boolean>>(
    () => Object.fromEntries(ctx.idofRows.map((r) => [r.id, true])),
  )
  const [reason, setReason] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  const [pos, setPos] = useState<{ top: number; left: number; width: number } | null>(null)

  // Portal + position:fixed off the trigger's rect — escapes the table's
  // overflow-auto clip AND the table-cell stacking quirk (an absolutely-
  // positioned popover inside a <td> is painted under later cells regardless
  // of z-index). Mirrors StatusInlineSelect. Right-aligned, clamped to the
  // viewport, flips above when there's no room below (matters on mobile,
  // where SAs work and the badge can sit low on a card).
  useLayoutEffect(() => {
    const place = () => {
      const vw = window.innerWidth, vh = window.innerHeight
      const width = Math.min(320, vw - 16)
      const r = triggerRef.current?.getBoundingClientRect()
      const right = r ? r.right : vw / 2 + width / 2
      const bottom = r ? r.bottom : vh / 2
      const topEdge = r ? r.top : vh / 2
      const left = Math.min(Math.max(8, right - width), vw - width - 8)
      const h = menuRef.current?.offsetHeight ?? 280
      let top = bottom + 4
      if (top + h > vh - 8) top = Math.max(8, topEdge - h - 4)
      setPos({ top, left, width })
    }
    place()
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    return () => {
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('resize', place)
    }
  }, [triggerRef])

  // Close on outside click + Escape (the trigger is excluded so its own click
  // doesn't immediately re-close the panel).
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node | null
      if (!t) return
      if (menuRef.current?.contains(t)) return
      if (triggerRef.current?.contains(t)) return
      onClose()
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [onClose, triggerRef])

  const newEnd = ctx.windowStart ? addHoursToTime(ctx.windowStart, ctx.idofHours) : null
  const selectedIds = ctx.idofRows.filter((r) => checked[r.id]).map((r) => r.id)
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
        if (!selectedIds.length) { setErr('Select at least one IDOF row.'); return }
        const res = await matchIdofHours({
          detachmentId: ctx.detachmentId, shift: ctx.shift,
          idofIds: selectedIds, newHours: ctx.windowHours, reason: reason || undefined,
        })
        if (res.error) { setErr(res.error); return }
      }
    } catch (e) {
      // Both writes can throw on a network/runtime failure; surface a short
      // message instead of an unhandled rejection (CLAUDE.md §7).
      setErr(actionFailureText(e, failedText('Save')))
      return
    }
    onClose()
  })

  if (typeof document === 'undefined') return null

  return createPortal(
    <div
      ref={menuRef}
      style={{ position: 'fixed', top: pos?.top ?? -9999, left: pos?.left ?? -9999, width: pos?.width ?? 320 }}
      className="z-50 bg-white rounded-lg shadow-xl border border-gray-200 p-3 text-left font-normal text-gray-900"
    >
      <div className="text-xs font-semibold text-gray-700 uppercase">Resolve drift · {shiftLabel}</div>
      <div className="text-xs text-gray-600 mt-1">
        Duty window <b className="text-gray-900">{fmtHrs(ctx.windowHours)}h</b> ≠ authorized IDOF <b className="text-gray-900">{ctx.idofRates.map((r) => `${fmtHrs(r)}h`).join(', ')}</b>. Pick the correct side:
      </div>

      {windowOption && (
        <label className={`flex gap-2 items-start border rounded-md p-2 mt-2 text-xs cursor-pointer ${dir === 'window' ? 'border-blue-300 bg-blue-50' : 'border-gray-200'}`}>
          {/* tap-ok: wrapped by this label's own multi-line p-2 card (title +
              description, comfortably >44px tall) — the whole card is the tap
              target, not the 16px dot */}
          <input type="radio" name={radioName} checked={dir === 'window'} onChange={() => setDir('window')} className="mt-0.5" />
          <span>
            <b>Set duty window → {fmtHrs(ctx.idofHours)}h</b>
            <span className="block text-gray-500">
              {ctx.windowStart && newEnd
                ? `${formatTime12(ctx.windowStart)} – ${formatTime12(newEnd)} (keeps the start)`
                : 'No explicit window to adjust.'}
            </span>
          </span>
        </label>
      )}
      {canEditWindow && !canReshapeWindow && (
        <div className="border border-gray-200 rounded-md p-2 mt-2 text-[11px] text-gray-500">
          Multiple IDOF rates ({ctx.idofRates.map((r) => `${fmtHrs(r)}h`).join(', ')}) — one duty window can&apos;t match them. Use <b>Set IDOF → {fmtHrs(ctx.windowHours)}h</b> below, or split the window manually.
        </div>
      )}

      {canMatchIdof && (
        <label className={`flex gap-2 items-start border rounded-md p-2 mt-2 text-xs cursor-pointer ${dir === 'idof' ? 'border-orange-300 bg-orange-50' : 'border-gray-200'}`}>
          {/* tap-ok: wrapped by this label's own multi-line p-2 card (title +
              description, comfortably >44px tall) — the whole card is the tap
              target, not the 16px dot */}
          <input type="radio" name={radioName} checked={dir === 'idof'} onChange={() => setDir('idof')} className="mt-0.5" />
          <span className="w-full">
            <b>Set IDOF → {fmtHrs(ctx.windowHours)}h</b> <span className="text-[10px] font-semibold text-red-700">signed record</span>
            <span className="block text-gray-500">Written to the audit log; changes billing &amp; deviation.</span>
            {dir === 'idof' && ctx.idofRows.map((r) => (
              <label key={r.id} className={cn(TAP_MD, 'flex items-center gap-1.5 mt-1 text-[11px] text-gray-700')}>
                {/* tap-ok: native checkbox wrapped by this <label>, which
                    carries TAP_MD — the label IS the 44px row */}
                <input type="checkbox" checked={!!checked[r.id]} onChange={(e) => setChecked((c) => ({ ...c, [r.id]: e.target.checked }))} />
                IDOF #{r.idofNumber ?? '—'} · {fmtHrs(r.currentHours)}h → {fmtHrs(ctx.windowHours)}h
              </label>
            ))}
          </span>
        </label>
      )}

      {dir === 'idof' && (
        <input
          value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (optional)"
          className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1 text-base md:text-xs mt-2')}
        />
      )}
      {err && <div className="text-[11px] text-red-600 mt-2">{err}</div>}
      <div className="flex gap-2 mt-3">
        <button type="button" disabled={isPending} onClick={submit}
          className={cn(TAP_MD, 'flex-1 text-xs bg-blue-600 text-white rounded px-2 py-1 hover:bg-blue-700 disabled:opacity-50')}>
          {isPending ? 'Saving…' : 'Confirm'}
        </button>
        <button type="button" disabled={isPending} onClick={onClose}
          className={cn(TAP_MD, 'text-xs bg-gray-100 text-gray-700 rounded px-2 py-1 hover:bg-gray-200')}>
          Cancel
        </button>
      </div>
    </div>,
    document.body,
  )
}

/** Inline (span-based) Hrs badge for the mobile manpower cards — same drift
 *  highlight + resolve popover as the desktop DutyHoursDisplay cell. */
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
  // the cell still shows the yellow drift signal + tooltip, just no dead popover.
  const canResolve = canEditMasterLists && drift && !!resolve && (canMatchIdof || (canEditWindow && (idofRates?.length ?? 0) === 1))
  const tip = drift ? driftTipText(hours, idofRates ?? []) : undefined
  return (
    <span className="ml-auto">
      <button
        ref={triggerRef}
        type="button"
        title={tip}
        onClick={canResolve ? () => setOpen(true) : undefined}
        className={cn(TAP_MD, `${drift ? 'bg-yellow-300 text-yellow-900 px-1.5 rounded font-semibold' : 'text-gray-400'} ${canResolve ? 'cursor-pointer' : 'cursor-default'}`)}
      >
        {fmtHrs(hours)}h{drift && ' ⚠'}
      </button>
      {canResolve && open && resolve && (
        <ResolveDriftPopover ctx={resolve} canMatchIdof={canMatchIdof} canEditWindow={canEditWindow}
          triggerRef={triggerRef as React.RefObject<HTMLElement | null>} onClose={() => setOpen(false)} />
      )}
    </span>
  )
}
