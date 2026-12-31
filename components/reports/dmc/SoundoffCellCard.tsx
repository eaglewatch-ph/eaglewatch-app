'use client'

import { photoHref } from '@/lib/storage/media-href'
import Link from 'next/link'
import { useEffect, useId, useRef, useState, useTransition } from 'react'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import LostPhotoNote, { type PhotoLostReason } from '@/components/reports/LostPhotoNote'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { confirmDtrEntry, unconfirmDtrEntry, deleteDtrEntry } from '@/lib/dtr-actions'
import {
  editGuardSoundoffWithReason,
  deleteGuardSoundoffSilent,
  createGuardSoundoffAsSA,
} from '@/app/dashboard/reports/guard/soundoff/actions'
import { REASON_CODES, REASON_LABELS, type ReasonCode } from '@/lib/dtr-reason'
import { computeTamperRisk } from '@/lib/tamper-risk'
import TamperRiskBadge from '@/components/TamperRiskBadge'
import { formatHM } from '@/lib/format/duration'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { formatTimestampDatePHT, isNoonPhtAnchor } from '@/lib/datetime/pht'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { useCellSoundoffs } from './useCellSoundoffs'
import { loadDtrCellDarPost } from '@/lib/dmc/soundoff-summary-action'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import PhotoThumb from '@/components/PhotoThumb'
import ReusedPhotoBadge from './ReusedPhotoBadge'
import CellComplianceSection from './CellComplianceSection'

// The summary shape lives in lib/dmc/cell-types.ts (shared with the server loader
// lib/dmc/soundoff-summary.ts); re-exported so existing imports keep compiling.
import type { SoundoffSummary, DmcCellSoundoffIds } from '@/lib/dmc/cell-types'
import type { DtrCellSoundoffsInput } from '@/lib/dmc/soundoff-summary-action'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { OWN_DTR_RECORD_NOTICE, isOwnDtrCell } from '@/lib/dtr/own-record-text'
import { SOUNDOFF_SELF_BACKFILL_REFUSED_MESSAGE } from '@/lib/soundoff/own-site-scope'
import { isTopFocusTrap, useFocusTrap } from '@/lib/use-focus-trap'
export type { SoundoffSummary }

/** Which page's server gate loadDtrCellSoundoffs applies (see lib/dmc/soundoff-summary-action.ts). */
export type DtrSoundoffSurface = DtrCellSoundoffsInput['surface']

// Permission context for which actions render. Admin overrides everything;
// SAs assigned to the cell's detachment can mutate any soundoff in that
// detachment; the original submitter can mutate their own row.
export type ViewerContext = {
  userId: string
  isAdmin: boolean
  saDetachmentIds: string[]
  /** The viewer's own employee ids (canonical uuids; [] for an admin or when the lookup failed): the DTR cell of such a guard gets no write buttons (#3259). */
  ownEmployeeIds?: string[]
}

// Card target shape, in one of two modes:
//   summaries  the caller already has the SoundoffSummary of each side (Duty Monitor): shown as is.
//   ids        the caller has only the ids (the DTR / DMC grids, which no longer ship every cell's
//              details): the card loads them with loadDtrCellSoundoffs when it opens; `surface`
//              says which page's gate applies.
// The dtr_entries fields (entryId, confirmed,
// manuallyEdited, dtrStatus, isExtension) are required when the card is
// mounted from a DMC pivot cell (which has a backing dtr_entries row);
// they're optional when mounted from the Sound-off surface where the
// card is keyed on (detachment, shift) without a dtr cell.
//
// guardId + detachmentId are required for the SA-create flow which needs
// to know which guard / detachment to backfill the new sound-off into.
type TargetBase = {
  guardName: string
  workDate: string
  detachmentName: string
  flagType: string | null
  // Required for permission gating + the SA-create flow.
  guardId: string
  detachmentId: string
  // Optional dtr-cell context (only when mounted from DMC pivot)
  entryId?: string
  storeId?: string | null // with detachmentId + dtrStatus: the scope Confirm is pinned to
  confirmed?: boolean
  manuallyEdited?: boolean
  dtrStatus?: string
  timeIn?: string | null // with the scope above: the shift's times the card showed
  timeOut?: string | null
  hours?: number | null // with editedAt: the row revision the card showed (#2974)
  editedAt?: string | null
  rev?: number | null
  isExtension?: boolean
  // DAR-owned date (DMC pivot): the card links to the DAR instead of offering hand deletion.
  darHref?: string | null
  darOwned?: boolean
}
type SummaryTarget = TargetBase & {
  startSoundoff: SoundoffSummary | null
  endSoundoff: SoundoffSummary | null
  dayOffSoundoff: SoundoffSummary | null
  soundoffIds?: undefined
  surface?: undefined
}
type IdTarget = TargetBase & {
  soundoffIds: DmcCellSoundoffIds
  surface: DtrSoundoffSurface
  startSoundoff?: undefined
  endSoundoff?: undefined
  dayOffSoundoff?: undefined
}
type Target = SummaryTarget | IdTarget
export type SoundoffCellTarget = Target
/** What GuardBox needs to close itself safely: a write in flight, and whether the page behind must re-read. */
export type CardCloseState = { pending: boolean; refresh: boolean }
// The target with its summaries in hand (supplied, or loaded). Everything below the loading gate reads this.
type ResolvedTarget = TargetBase & {
  startSoundoff: SoundoffSummary | null
  endSoundoff: SoundoffSummary | null
  dayOffSoundoff: SoundoffSummary | null
}

// Fixed copy: a failed load never shows the action's error text (hard rule h34).
const LOAD_FAILED = 'Loading the sound-off details failed — check your connection and try again.'

// Independent boolean flags derived from the target so the SA sees ALL
// applicable categories — `dtr_entries.flag_type` is single-valued by DB
// design (priority CASE), so a 13hr End on a 12hr-prescribed post with no
// Start row would otherwise hide the missing-start signal behind extension.
type DerivedFlag = {
  key: string
  label: string
  category: 'over' | 'under' | 'attention' | 'duplicate'
}

// A DAR day counts the scheduled hours, not the time on duty (20270315110000): both figures, when they differ on a DAR-owned cell.
function darCapped(target: ResolvedTarget): { onDuty: string; counted: string } | null {
  if (!target.darOwned || target.manuallyEdited || target.hours == null || !target.timeIn || !target.timeOut) return null
  const onDuty = Math.round((Date.parse(target.timeOut) - Date.parse(target.timeIn)) / 36_000) / 100
  const counted = Number(target.hours)
  if (!(onDuty - counted >= 0.05)) return null
  const oneDecimal = (n: number) => String(Math.round(n * 10) / 10)
  return { onDuty: oneDecimal(onDuty), counted: oneDecimal(counted) }
}

function deriveFlags(target: ResolvedTarget): DerivedFlag[] {
  const flags: DerivedFlag[] = []
  // dtrStatus is optional (present only when mounted from DMC). Treat
  // missing as "present" so missing-start/missing-end derivation still
  // surfaces on the Sound-off surface.
  const isPresent = (target.dtrStatus ?? 'present') === 'present'

  const capped = darCapped(target)
  if (capped) {
    flags.push({ key: 'over', label: `On duty ${capped.onDuty} h, ${capped.counted} h counted`, category: 'over' })
  } else if (target.isExtension) {
    const ext = target.endSoundoff?.extensionDetail
    let label: string
    if (ext?.minutesPastEnd != null) {
      // New P1a rule: detachment has duty_*_end configured — show time-based overshoot
      label = `Past end by ${formatHM(ext.minutesPastEnd)}`
    } else if (ext) {
      // Fallback rule: prescribed-hours overshoot
      label = `Over authorized hours (${ext.actual}/${ext.prescribed})`
    } else {
      label = 'Over authorized hours'
    }
    flags.push({ key: 'over', label, category: 'over' })
  }
  const und = target.endSoundoff?.undertimeDetail
  if (und) {
    flags.push({
      key: 'under',
      label: `Under authorized hours (${und.actual}/${und.prescribed})`,
      category: 'under',
    })
  }
  if (isPresent && !target.darOwned && !target.startSoundoff) {
    flags.push({ key: 'missing_start', label: 'Missing start sound-off', category: 'attention' })
  }
  if (isPresent && !target.darOwned && !target.endSoundoff) {
    flags.push({ key: 'missing_end', label: 'Missing end sound-off', category: 'attention' })
  }
  if (target.flagType === 'mismatch') {
    flags.push({ key: 'mismatch', label: 'Hours mismatch', category: 'attention' })
  }
  if (target.flagType === 'day_off_conflict') {
    flags.push({ key: 'day_off_conflict', label: 'Day-off conflict', category: 'attention' })
  }
  if (target.flagType === 'duplicate_soundoff') {
    flags.push({ key: 'duplicate', label: 'Duplicate sound-off', category: 'duplicate' })
  }
  return flags
}

const FLAG_CATEGORY_CLASS: Record<DerivedFlag['category'], string> = {
  over:       'bg-amber-50 text-amber-800 border-amber-200',
  under:      'bg-sky-50 text-sky-800 border-sky-200',
  attention:  'bg-red-50 text-red-700 border-red-200',
  duplicate:  'bg-purple-50 text-purple-800 border-purple-200',
}


function describePrior(prior: SoundoffSummary['prior'], type: SoundoffSummary['type']): string {
  if (!prior) return ''
  const parts: string[] = []
  if (prior.shift && prior.shift !== null) parts.push(prior.shift)
  if (type === 'end' && prior.hoursRendered != null) parts.push(`${prior.hoursRendered}hr`)
  return parts.join(' · ')
}

function describeCurrent(s: SoundoffSummary): string {
  const parts: string[] = []
  if (s.shift) parts.push(s.shift)
  if (s.type === 'end' && s.hoursRendered != null) parts.push(`${s.hoursRendered}hr`)
  return parts.join(' · ')
}

export default function SoundoffCellCard({
  target,
  revalidatePath,
  onClose,
  hideDtrFooter = false,
  initialTab,
  viewer,
  showCompliance = false,
  closesStartId,
  inBox,
  canFile,
  formShift,
}: {
  target: Target
  revalidatePath: string
  onClose: (refresh: boolean) => void
  // When true, hides Confirm / Unconfirm / Delete footer buttons (used
  // when the card is opened from the Sound-off surface where there's no
  // backing dtr_entries row). Close button still renders.
  hideDtrFooter?: boolean
  // Pre-select 'start' or 'end' tab. Defaults to first populated tab.
  initialTab?: 'start' | 'end'
  // Permission context. Optional so existing callers (Sound-off surface)
  // keep working without permission gating — they fall back to "everyone
  // who reaches the modal can mutate" since the underlying server actions
  // re-check permissions anyway. The DMC pivot caller passes a real value.
  viewer?: ViewerContext
  // McDonald's DTR page only: a lazy "Store & compliance" section under the details (id-mode targets, which carry a surface).
  showCompliance?: boolean
  // File End: the one open Start the End created here must close.
  closesStartId?: string
  // Given by GuardBox: the card is drawn inside the box, which is the dialog (no backdrop, title, focus trap, Escape or Close of its own).
  inBox?: (state: CardCloseState) => void
  // The Sound-off board's own filing rule (open period, admin edit right): false hides Create. It can only narrow.
  canFile?: boolean
  // The board shift the box was opened from: what a new filing starts on.
  formShift?: 'DS' | 'NS'
}) {
  // Which sides exist: known from the ids / summaries alone, so the tabs and the Pending labels
  // render before (and without) the details.
  const idTarget = target.soundoffIds !== undefined ? target : null
  const has = idTarget
    ? { start: !!idTarget.soundoffIds.start, end: !!idTarget.soundoffIds.end, dayOff: !!idTarget.soundoffIds.dayOff }
    : { start: !!target.startSoundoff, end: !!target.endSoundoff, dayOff: !!target.dayOffSoundoff }
  const loadIds = idTarget
    ? [idTarget.soundoffIds.start, idTarget.soundoffIds.end, idTarget.soundoffIds.dayOff].filter((x): x is string => !!x)
    : []
  const remote = useCellSoundoffs(
    idTarget && loadIds.length > 0
      ? { surface: idTarget.surface, detachmentId: idTarget.detachmentId, workDate: idTarget.workDate, soundoffIds: loadIds }
      : null,
  )
  const detailsLoaded = !idTarget || loadIds.length === 0 || remote.summaries !== null
  const pick = (id: string | null | undefined): SoundoffSummary | null => (id ? remote.summaries?.[id] ?? null : null)
  const resolved: ResolvedTarget = idTarget
    ? {
        ...idTarget,
        startSoundoff: pick(idTarget.soundoffIds.start),
        endSoundoff: pick(idTarget.soundoffIds.end),
        dayOffSoundoff: pick(idTarget.soundoffIds.dayOff),
      }
    : (target as SummaryTarget)
  const dayOffMode = has.dayOff && !has.start && !has.end
  const flags = detailsLoaded ? deriveFlags(resolved) : []
  const [activeTab, setActiveTab] = useState<'start' | 'end'>(() => {
    // A DAR-owned day only has tabs for the sides that were filed.
    if (initialTab && (!target.darOwned || has[initialTab])) return initialTab
    if (has.start) return 'start'
    if (has.end) return 'end'
    return 'start'
  })

  // DAR-owned: the hours come from the daily report, so a side with no sound-off is not "Pending" and has nothing to create.
  const sides = (['start', 'end'] as const).filter((id) => !target.darOwned || has[id])
  const showBody = dayOffMode || !target.darOwned || has[activeTab]

  const tab = dayOffMode
    ? resolved.dayOffSoundoff
    : (activeTab === 'start' ? resolved.startSoundoff : resolved.endSoundoff)
  // The body needs the clicked side's details but they have not arrived (first load / failed).
  const tabNeedsDetails = !detailsLoaded && (dayOffMode ? has.dayOff : has[activeTab])

  const [editing, setEditing] = useState(false)
  // Bumped when an edit keeps the card open: remounts the compliance section so its shift highlight / late flag re-read the saved shift.
  const [complianceKey, setComplianceKey] = useState(0)
  const [creating, setCreating] = useState(false)
  const [hours, setHours] = useState<string>('')
  const [shift, setShift] = useState<'DS' | 'NS'>('DS')
  const [reasonCode, setReasonCode] = useState<ReasonCode>('incorrect_soundoff_data')
  const [reasonDetail, setReasonDetail] = useState('')
  const [error, setError] = useState<string | null>(null)
  // Set when an edit saved but the DTR cell will not follow it (hand-edited /
  // leave / absent / DAR-owned). The card stays open to show it; `dirty` makes
  // the eventual close ask the parent to refresh (the edit DID save).
  const [warning, setWarning] = useState<string | null>(null)
  const [dirty, setDirty] = useState(false)
  const [isPending, startTransition] = useTransition()
  // A failed load asks the grid to repaint on close (a sound-off deleted elsewhere cannot be fixed by Retry).
  const closeRefresh = dirty || remote.phase === 'error'
  // Dialog landmarks, focus trap and Escape follow DarConflictPanel: Escape takes the same path as the Close button, is ignored while a write is in flight,
  // and is ignored when it already dismissed a delete confirmation above this card (those are not traps, so e.defaultPrevented says so).
  const titleId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  useFocusTrap(!inBox, dialogRef)
  const pendingRef = useRef(isPending)
  const closeRef = useRef<() => void>(() => {})
  useEffect(() => {
    pendingRef.current = isPending
    closeRef.current = () => onClose(closeRefresh)
    inBox?.({ pending: isPending, refresh: closeRefresh })
  })
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'Escape' || e.defaultPrevented || pendingRef.current) return
      if (!isTopFocusTrap(dialogRef.current)) return
      closeRef.current()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])
  // Two independent confirms. The sound-off id is captured when Delete is clicked (not read from
  // the active tab at confirm time) and kept after close so the copy never blanks mid-animation.
  const [deleteSoundoffOpen, setDeleteSoundoffOpen] = useState(false)
  const [deleteSoundoffId, setDeleteSoundoffId] = useState<string | null>(null)
  const [deleteDtrOpen, setDeleteDtrOpen] = useState(false)
  const [editLoaded, setEditLoaded] = useState<{ id: string; shift: string | null; hours: number | null } | null>(null)

  // Permission rules. Server actions re-check, but the UI uses these to
  // decide which buttons render. When `viewer` isn't passed (legacy callers)
  // we permit the actions and let the server reject if needed.
  const isSAForThisDetachment = !!viewer && viewer.saDetachmentIds.includes(target.detachmentId)
  // #3259: the server refuses add / edit / confirm / unconfirm / delete on a DTR cell of the viewer's own employee record (a non-admin), so those buttons are not shown.
  const ownRecord = isOwnDtrCell(viewer, target.guardId)
  const canCreate = (!viewer || viewer.isAdmin || isSAForThisDetachment) && !ownRecord && canFile !== false
  function canMutate(s: SoundoffSummary): boolean {
    if (!viewer) return true
    if (viewer.isAdmin) return true
    if (isSAForThisDetachment) return true
    return s.submittedById === viewer.userId
  }

  // R3-B2: the draft belongs to the row it opened on (editLoaded.id). When the parent hands the mounted card another row (another cell or guard picked behind it),
  // close the draft instead of letting Save send the old id under the new heading / the new row's type.
  if (editing && editLoaded && tab?.id !== editLoaded.id) {
    setEditing(false)
    setEditLoaded(null)
    setError(null)
  }

  function openEditFor(s: SoundoffSummary) {
    // The baseline of the stale-form check is captured with the draft (R1-B8): a refresh that hands the open card newer values must
    // not move it under a draft that still holds the old ones. The target id is pinned the same way (R2-B2): the draft is only ever sent for the
    // row it was made for, never for whichever row the tab shows when Save is pressed.
    setEditLoaded({ id: s.id, shift: s.shift ?? null, hours: s.hoursRendered ?? null })
    setWarning(null)
    setHours(s.hoursRendered != null ? String(s.hoursRendered) : '')
    setShift(s.shift === 'NS' ? 'NS' : 'DS')
    setReasonCode('incorrect_soundoff_data')
    setReasonDetail('')
    setError(null)
    setEditing(true)
    setCreating(false)
  }

  function openCreateForActiveTab() {
    setHours('')
    // File End starts on the shift of the Start it closes, any other filing on the board shift it was opened from: a night duty is not filed as a day one.
    setShift(closesStartId && resolved.startSoundoff ? (resolved.startSoundoff.shift === 'NS' ? 'NS' : 'DS') : formShift ?? 'DS')
    // 'no_soundoff_submitted' is the natural reason for an SA backfill — the
    // guard didn't file, so the SA records the duty manually.
    setReasonCode('no_soundoff_submitted')
    setReasonDetail('')
    setError(null)
    setCreating(true)
    setEditing(false)
  }

  function askDeleteSoundoff(s: SoundoffSummary) {
    setDeleteSoundoffId(s.id)
    setDeleteSoundoffOpen(true)
  }

  // isPending (this card's one transition) covers both confirmed deletes: every action button is
  // disabled while it runs, so neither dialog can open mid-call.
  function runDeleteSoundoff() {
    const id = deleteSoundoffId
    if (!id) return
    setError(null)
    startTransition(async () => {
      try {
        const res = await deleteGuardSoundoffSilent(id, revalidatePath)
        if (res.error) {
          setError(res.error)
          toast.error(res.error)
        } else {
          toast.success('Sound-off moved to Trash')
          onClose(true)
        }
      } catch (e) {
        if (isNextRedirect(e)) return
        toast.error(actionFailureText(e, maybeDoneText('Delete', 'in Trash')))
      } finally {
        setDeleteSoundoffOpen(false)
      }
    })
  }

  function runDeleteDtrEntry() {
    const entryId = target.entryId
    if (!entryId) return
    setError(null)
    startTransition(async () => {
      try {
        const res = await deleteDtrEntry(entryId, revalidatePath)
        if (res.error) {
          setError(res.error)
          toast.error(res.error)
        } else {
          toast.success('DTR entry deleted')
          onClose(true)
        }
      } catch (e) {
        if (isNextRedirect(e)) return
        toast.error(actionFailureText(e, maybeDoneText('Delete', 'deleted')))
      } finally {
        setDeleteDtrOpen(false)
      }
    })
  }

  function saveCreate() {
    setError(null)
    if (reasonCode === 'other' && !reasonDetail.trim()) {
      setError('Please describe the reason.')
      return
    }
    const type = activeTab // 'start' | 'end'
    const hrsNum = type === 'end' ? parseFloat(hours) : null
    if (type === 'end' && (Number.isNaN(hrsNum!) || hrsNum! < 0 || hrsNum! > 48)) {
      setError('Hours must be between 0 and 48.')
      return
    }
    startTransition(async () => {
      try {
        const res = await createGuardSoundoffAsSA({
          guardId:       target.guardId,
          detachmentId:  target.detachmentId,
          workDate:      target.workDate,
          type,
          shift,
          hoursRendered: hrsNum,
          reasonCode,
          reasonDetail:  reasonDetail.trim() || null,
          ...(type === 'end' && closesStartId ? { closesStartId } : {}),
        }, revalidatePath)
        if (res.error) setError(res.error)
        else { setCreating(false); onClose(true) }
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'dmc:create-soundoff')
        // A lost answer can follow a saved row: the page re-reads when the card closes.
        setDirty(true)
        setError(actionFailureText(e, maybeDoneText('Save', 'filed')))
      }
    })
  }

  function saveEdit(s: SoundoffSummary) {
    setError(null)
    if (reasonCode === 'other' && !reasonDetail.trim()) {
      setError('Please describe the reason.')
      return
    }
    const hrsNum = s.type === 'end' ? parseFloat(hours) : null
    if (s.type === 'end' && (Number.isNaN(hrsNum!) || hrsNum! < 0 || hrsNum! > 48)) {
      setError('Hours must be between 0 and 48.')
      return
    }
    startTransition(async () => {
      const res = await editGuardSoundoffWithReason({
        soundoffId: editLoaded?.id ?? s.id,
        hoursRendered: hrsNum,
        shift: s.type === 'day_off' ? null : shift,
        reasonCode,
        reasonDetail: reasonDetail.trim() || null,
        expected: editLoaded ? { shift: editLoaded.shift, hours: editLoaded.hours } : undefined,
      }, revalidatePath)
      if (res.error) setError(res.error)
      else if (res.warning) {
        setEditing(false); setWarning(res.warning); setDirty(true)
        // The card stays open: reload so it shows the saved values, not the pre-edit ones.
        if (idTarget) { remote.reload(); setComplianceKey((n) => n + 1) }
      }
      else { setEditing(false); onClose(true) }
    })
  }

  return (
    <div
      // tap-ok: full-screen backdrop — click-anywhere-to-close, not a discrete tap target
      className={inBox ? undefined : 'fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4'}
      onClick={inBox ? undefined : () => onClose(closeRefresh)}
    >
      <div
        {...(inBox ? {} : { ref: dialogRef, tabIndex: -1, role: 'dialog', 'aria-modal': true, 'aria-labelledby': titleId })}
        className={inBox ? undefined : 'bg-white outline-none rounded-xl shadow-xl w-full max-w-2xl max-h-[90dvh] overflow-y-auto'}
        onClick={inBox ? undefined : (e) => e.stopPropagation()}
      >
        {/* Header (in the box: the flags only, the box has the title) */}
        {(!inBox || flags.length > 0) && <div className="px-6 py-4 border-b border-gray-200">
          {!inBox && <div className="flex items-start justify-between gap-3">
            <div>
              <h2 id={titleId} className="text-lg font-semibold text-gray-900">{target.guardName}</h2>
              <p className="text-sm text-gray-500 mt-0.5">
                {target.workDate} · {target.detachmentName}
              </p>
            </div>
          </div>}
          {flags.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {flags.map((f) => (
                <span
                  key={f.key}
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium border ${FLAG_CATEGORY_CLASS[f.category]}`}
                >
                  ⚠ {f.label}
                </span>
              ))}
            </div>
          )}
          {detailsLoaded && darCapped(resolved) && (
            <p className="mt-1.5 text-xs text-muted-foreground">
              Time over the schedule counts only when a Beyond 12 report for this shift is acknowledged by Post Deployment and Manhour.
            </p>
          )}
        </div>}

        {target.darOwned && <DarDayBlock target={target} surface={idTarget?.surface ?? null} />}

        {/* Tabs (skipped for day-off) */}
        {!dayOffMode && sides.length > 0 && (
          <div className="px-6 pt-3 flex gap-1 border-b border-gray-100">
            {sides.map((id) => {
              const label = id === 'start' ? 'Start of Duty' : 'End of Duty'
              const active = activeTab === id
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => { setActiveTab(id); setEditing(false); setWarning(null) }}
                  className={`${TAP_MD} text-sm px-3 py-2 -mb-px border-b-2 ${active ? 'border-slate-900 text-slate-900 font-medium' : 'border-transparent text-gray-500 hover:text-gray-800'}`}
                >
                  {label}
                  {!has[id] && <span className="ml-1.5 text-[10px] uppercase tracking-wide text-amber-600">Pending</span>}
                </button>
              )
            })}
          </div>
        )}

        {/* Body */}
        {showBody && <div className="px-6 py-4">
          {tabNeedsDetails ? (
            remote.phase === 'error' ? (
              <div role="alert" className="space-y-2">
                <p className="text-sm text-red-700">{LOAD_FAILED}</p>
                <button
                  type="button"
                  onClick={remote.reload}
                  className={`${TAP_MD} text-sm px-3 py-1.5 rounded-lg border border-gray-300 bg-white hover:bg-gray-100 text-gray-700`}
                >
                  Retry
                </button>
              </div>
            ) : (
              <p role="status" aria-busy="true" className="text-sm text-gray-500">Loading sound-off details…</p>
            )
          ) : !tab ? (
            <PendingTab
              type={activeTab}
              canCreate={canCreate}
              ownRecord={ownRecord}
              creating={creating}
              hours={hours}
              setHours={setHours}
              shift={shift}
              setShift={setShift}
              reasonCode={reasonCode}
              setReasonCode={setReasonCode}
              reasonDetail={reasonDetail}
              setReasonDetail={setReasonDetail}
              error={error}
              isPending={isPending}
              onStartCreate={openCreateForActiveTab}
              onCancelCreate={() => { setCreating(false); setError(null) }}
              onSaveCreate={saveCreate}
              closes={activeTab === 'end' && closesStartId ? closesLine(closesStartId, resolved.startSoundoff) : null}
            />
          ) : (
            <>
            {/* A reload (after an edit that kept the card open, or a failed one) keeps the details on screen. */}
            {idTarget && remote.phase === 'loading' && (
              <p role="status" aria-busy="true" className="text-xs text-gray-500 mb-2">Refreshing sound-off details…</p>
            )}
            {idTarget && remote.phase === 'error' && (
              <div role="alert" className="mb-2 flex items-center gap-2 flex-wrap">
                <p className="text-xs text-red-700">{LOAD_FAILED}</p>
                <button
                  type="button"
                  onClick={remote.reload}
                  className={`${TAP_MD} text-xs px-2 py-1 rounded-lg border border-gray-300 bg-white hover:bg-gray-100 text-gray-700`}
                >
                  Retry
                </button>
              </div>
            )}
            <SoundoffPanel
              soundoff={tab}
              dayOffMode={dayOffMode}
              canEdit={canMutate(tab)}
              canDelete={canMutate(tab)}
              warning={warning}
              editing={editing}
              hours={hours}
              setHours={setHours}
              shift={shift}
              setShift={setShift}
              reasonCode={reasonCode}
              setReasonCode={setReasonCode}
              reasonDetail={reasonDetail}
              setReasonDetail={setReasonDetail}
              error={error}
              isPending={isPending}
              onStartEdit={() => openEditFor(tab)}
              onCancelEdit={() => { setEditing(false); setError(null) }}
              onSaveEdit={() => saveEdit(tab)}
              onDelete={() => askDeleteSoundoff(tab)}
            />
            </>
          )}
        </div>}

        {showCompliance && idTarget && (
          <CellComplianceSection key={complianceKey} surface={idTarget.surface} detachmentId={idTarget.detachmentId} guardId={idTarget.guardId} date={idTarget.workDate} />
        )}

        {/* Footer — DTR-cell-level actions (writes to dtr_entries, not soundoff).
            Hidden on the Sound-off surface where there's no backing dtr cell. */}
        {(!inBox || target.darHref || (!hideDtrFooter && target.entryId)) && <div className="px-6 py-3 border-t border-gray-200 flex items-center justify-between gap-2 bg-gray-50 rounded-b-xl">
          <div className="flex gap-2 flex-wrap">
            {target.darHref && (
              <Link
                href={target.darHref}
                className={`${TAP_MD} inline-flex items-center text-sm px-3 py-1.5 rounded-lg border border-indigo-300 bg-indigo-50 hover:bg-indigo-100 text-indigo-800 font-medium`}
              >
                Edit in DAR
              </Link>
            )}
            {!hideDtrFooter && target.entryId && ownRecord && (
              <p className="text-xs text-muted-foreground self-center">{OWN_DTR_RECORD_NOTICE}</p>
            )}
            {!hideDtrFooter && target.entryId && !ownRecord && !target.confirmed && (
              <button
                type="button"
                disabled={isPending}
                onClick={() => {
                  setError(null)
                  startTransition(async () => {
                    const res = await confirmDtrEntry(target.entryId!, revalidatePath, { detachmentId: target.detachmentId, storeId: target.storeId ?? null, status: target.dtrStatus ?? '', timeIn: target.timeIn ?? null, timeOut: target.timeOut ?? null, hours: target.hours ?? null, editedAt: target.editedAt ?? null, rev: target.rev ?? null })
                    if (res.error) {
                      setError(res.error)
                      toast.error(res.error)
                    } else onClose(true)
                  })
                }}
                className={`${TAP_MD} text-sm px-3 py-1.5 rounded-lg border border-green-300 bg-green-50 hover:bg-green-100 text-green-800 font-medium`}
              >
                Confirm
              </button>
            )}
            {!hideDtrFooter && target.entryId && !ownRecord && target.confirmed && (
              <button
                type="button"
                disabled={isPending}
                onClick={() => {
                  setError(null)
                  startTransition(async () => {
                    const res = await unconfirmDtrEntry(target.entryId!, revalidatePath)
                    if (res.error) {
                      setError(res.error)
                      toast.error(res.error)
                    } else onClose(true)
                  })
                }}
                className={`${TAP_MD} text-sm px-3 py-1.5 rounded-lg border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-800`}
              >
                Unconfirm
              </button>
            )}
            {!hideDtrFooter && target.entryId && !ownRecord && target.manuallyEdited && !target.darOwned && (
              <button
                type="button"
                disabled={isPending}
                onClick={() => setDeleteDtrOpen(true)}
                className={`${TAP_MD} text-sm px-3 py-1.5 rounded-lg border border-red-200 bg-red-50 hover:bg-red-100 text-red-700`}
              >
                Delete entry
              </button>
            )}
          </div>
          {!inBox && <button
            type="button"
            onClick={() => onClose(closeRefresh)}
            className={`${TAP_MD} text-sm px-4 py-1.5 rounded-lg border border-gray-300 bg-white hover:bg-gray-100 text-gray-700`}
          >
            Close
          </button>}
        </div>}
        {/* Both confirms live inside the stopPropagation panel: portal events bubble through the
            React tree, so a dialog under the backdrop would let Cancel/Confirm/overlay clicks reach
            onClose(false) and dismiss this card. */}
        <ConfirmActionDialog
          open={deleteSoundoffOpen}
          onOpenChange={setDeleteSoundoffOpen}
          title="Delete this sound-off?"
          description="It moves to Trash — a super-admin can restore it."
          confirmLabel="Delete"
          pendingLabel="Deleting…"
          pending={isPending}
          onConfirm={runDeleteSoundoff}
        />
        <ConfirmActionDialog
          open={deleteDtrOpen}
          onOpenChange={setDeleteDtrOpen}
          title="Delete this DTR entry?"
          description="This cannot be undone."
          confirmLabel="Delete"
          pendingLabel="Deleting…"
          pending={isPending}
          onConfirm={runDeleteDtrEntry}
        />
      </div>
    </div>
  )
}

// One tab body — soundoff details + diff line + inline edit form.
function SoundoffPanel({
  soundoff: s,
  dayOffMode,
  canEdit,
  canDelete,
  warning,
  editing,
  hours, setHours,
  shift, setShift,
  reasonCode, setReasonCode,
  reasonDetail, setReasonDetail,
  error,
  isPending,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
  onDelete,
}: {
  soundoff: SoundoffSummary
  dayOffMode: boolean
  canEdit: boolean
  canDelete: boolean
  warning: string | null
  editing: boolean
  hours: string
  setHours: (v: string) => void
  shift: 'DS' | 'NS'
  setShift: (v: 'DS' | 'NS') => void
  reasonCode: ReasonCode
  setReasonCode: (v: ReasonCode) => void
  reasonDetail: string
  setReasonDetail: (v: string) => void
  error: string | null
  isPending: boolean
  onStartEdit: () => void
  onCancelEdit: () => void
  onSaveEdit: () => void
  onDelete: () => void
}) {
  const editEnabled = !dayOffMode || s.type === 'day_off'
  const priorStr = s.prior ? describePrior(s.prior, s.type) : ''
  const currentStr = describeCurrent(s)
  const hasDiff = !!s.updatedAt && (priorStr !== currentStr) && priorStr !== ''
  // Edited-by line only renders when the editor differs from the submitter —
  // otherwise we'd duplicate "Submitted by X" with "Edited by X" for guards
  // who self-edit. ID comparison (not name) so two people with the same name
  // don't collide.
  const showEditedLine = !!s.lastEditedById && !!s.updatedAt && s.lastEditedById !== s.submittedById
  const photoLink = photoHref(s.photoUrl)
  const noPhoto = (
    <div className="w-32 h-32 rounded-lg bg-gray-100 border border-gray-200 flex items-center justify-center text-xs text-gray-400">
      No photo
    </div>
  )

  return (
    <div className="space-y-3">
      <div className="flex gap-4">
        {s.photoUrl && s.photoLostAt ? (
          <div className="shrink-0 w-32 h-32 flex items-center justify-center rounded-lg border border-dashed border-gray-300 p-2 text-center">
            <LostPhotoNote reason={s.photoLostReason as PhotoLostReason} />
          </div>
        ) : s.photoUrl ? (
          <div className="shrink-0 space-y-1">
            {photoLink ? (
              <a href={photoLink} target="_blank" rel="noreferrer" className={`${TAP_MD} block`}>
                <PhotoThumb
                  src={s.photoUrl}
                  alt="Sound-off photo"
                  className="w-32 h-32 object-cover rounded-lg border border-gray-200"
                />
              </a>
            ) : noPhoto}
            <ReusedPhotoBadge soundoffId={s.id} photoReused={s.photoReused} />
            {s.photoSource === 'picker' && (
              <span
                className="inline-block text-[10px] font-semibold uppercase tracking-wide bg-amber-100 text-amber-900 border border-amber-300 rounded px-1.5 py-0.5"
                title="Guard chose this photo from their device gallery via the fallback picker, not the real-time camera."
              >
                ⚠ From gallery
              </span>
            )}
          </div>
        ) : noPhoto}
        <div className="flex-1 text-sm space-y-1">
          <div className="text-gray-500">
            Submitted by{' '}
            <span className="text-gray-900 font-medium">{s.submittedByName ?? 'Unknown'}</span>
            {' · '}
            <span className="text-gray-900 font-medium"><PhtDateTime value={s.submittedAt} preset="medium" fallback={''} /></span>
          </div>
          {showEditedLine && (
            <div className="text-gray-500">
              Edited by{' '}
              <span className="text-gray-900 font-medium">{s.lastEditedByName ?? 'Unknown'}</span>
              {' · '}
              <span className="text-gray-900 font-medium"><PhtDateTime value={s.updatedAt} preset="medium" fallback={''} /></span>
            </div>
          )}
          {s.shift && (
            <div className="text-gray-500">
              Shift <span className="text-gray-900 font-medium">{s.shift}</span>
            </div>
          )}
          {s.type === 'end' && (
            <div className="text-gray-500">
              Hours rendered <span className="text-gray-900 font-medium">{s.hoursRendered ?? '—'}</span>
            </div>
          )}
          {s.type === 'day_off' && (
            <div className="text-gray-500">
              <span className="inline-block px-2 py-0.5 rounded bg-blue-50 text-blue-700 text-xs font-medium border border-blue-200">Day-Off</span>
            </div>
          )}
          {(s.latitude != null && s.longitude != null) && (
            <div className="text-gray-500 flex items-center gap-2 flex-wrap">
              <span>
                GPS{' '}
                <a
                  href={`https://maps.google.com/?q=${s.latitude},${s.longitude}`}
                  target="_blank"
                  rel="noreferrer"
                  className={`${TAP_MD} inline-flex items-center md:inline text-blue-600 hover:underline`}
                >
                  {s.latitude.toFixed(5)}, {s.longitude.toFixed(5)}
                </a>
              </span>
              {s.type !== 'day_off' && (() => {
                const risk = computeTamperRisk({
                  latitude:  s.latitude,
                  longitude: s.longitude,
                  photoUrl:  s.photoUrl,
                  isOnDuty:  true,
                })
                return <TamperRiskBadge risk={risk} verifiedFallback />
              })()}
            </div>
          )}
        </div>
      </div>

      {hasDiff && (
        <div className="rounded-md bg-purple-50 border border-purple-200 px-3 py-2 text-xs text-purple-900">
          <div>
            <strong>Originally submitted:</strong> {priorStr || '—'}
            {' '}→{' '}
            <strong>edited{s.lastEditedByName ? ` by ${s.lastEditedByName}` : ''}{s.updatedAt ? ` ${formatPhtDateTime(s.updatedAt, 'medium', { fallback: '' })}` : ''}</strong>
            {' to:'} {currentStr || '—'}
          </div>
          {s.editReasonCode && (
            <div className="mt-1 text-purple-700">
              Reason: {REASON_LABELS[s.editReasonCode as ReasonCode] ?? s.editReasonCode}
              {s.editReasonDetail ? ` — ${s.editReasonDetail}` : ''}
            </div>
          )}
        </div>
      )}

      <div className="flex gap-2 pt-1 flex-wrap">
        <a
          href={`/dashboard/reports/guard/soundoff/${s.id}/edit`}
          target="_blank"
          rel="noreferrer"
          className={`${TAP_MD} block text-sm px-3 py-1.5 rounded-lg border border-gray-300 bg-white hover:bg-gray-50 text-gray-700`}
        >
          View →
        </a>
        {editEnabled && !editing && canEdit && (
          <button
            type="button"
            onClick={onStartEdit}
            className={`${TAP_MD} text-sm px-3 py-1.5 rounded-lg border border-slate-900 bg-slate-900 hover:bg-slate-800 text-white`}
          >
            ✎ Edit
          </button>
        )}
        {!editing && canDelete && (
          <button
            type="button"
            onClick={onDelete}
            disabled={isPending}
            className={`${TAP_MD} text-sm px-3 py-1.5 rounded-lg border border-red-200 bg-red-50 hover:bg-red-100 text-red-700 disabled:opacity-50`}
          >
            Delete
          </button>
        )}
      </div>

      {warning && !editing && (
        <div
          role="status"
          className="mt-2 text-sm text-amber-900 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2"
        >
          {warning}
        </div>
      )}

      {editing && (
        <div className="mt-2 rounded-lg border border-gray-200 bg-gray-50 p-3 space-y-3">
          {s.type === 'end' && (
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Hours rendered</label>
              <input
                type="number"
                step="0.25"
                min="0"
                max="48"
                value={hours}
                onChange={(e) => setHours(e.target.value)}
                className={`${TAP_MD} w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`}
              />
            </div>
          )}
          {s.type !== 'day_off' && (
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Shift</label>
              <select
                value={shift}
                onChange={(e) => setShift(e.target.value as 'DS' | 'NS')}
                className={`${TAP_SELECT_MD} w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`}
              >
                <option value="DS">Day Shift (DS)</option>
                <option value="NS">Night Shift (NS)</option>
              </select>
            </div>
          )}
          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1">Reason</label>
            <select
              value={reasonCode}
              onChange={(e) => setReasonCode(e.target.value as ReasonCode)}
              className={`${TAP_SELECT_MD} w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`}
            >
              {REASON_CODES.map((code) => (
                <option key={code} value={code}>{REASON_LABELS[code]}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1">
              Details {reasonCode === 'other' && <span className="text-red-600">*</span>}
            </label>
            <textarea
              value={reasonDetail}
              onChange={(e) => setReasonDetail(e.target.value)}
              rows={2}
              placeholder="Optional context for the edit"
              className={`${TAP_MD} w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`}
            />
          </div>
          {error && (
            <div className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
              {error}
            </div>
          )}
          <div className="flex gap-2 justify-end">
            <button
              type="button"
              onClick={onCancelEdit}
              className={`${TAP_MD} text-sm px-3 py-1.5 rounded-lg border border-gray-300 bg-white hover:bg-gray-100 text-gray-700`}
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={onSaveEdit}
              disabled={isPending}
              className={`${TAP_MD} text-sm px-4 py-1.5 rounded-lg font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50`}
            >
              {isPending ? 'Saving…' : 'Save'}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/** Names the Start a File End will close; a staff-filed Start carries noon, not a real time. */
function closesLine(startId: string, start: SoundoffSummary | null): string {
  if (start?.id !== startId) return 'This End will close the open Start of this duty.'
  if (isNoonPhtAnchor(start.submittedAt)) return `This End will close the Start of ${formatTimestampDatePHT(start.submittedAt)}, filed by staff, time not known.`
  return `This End will close the Start filed ${formatPhtDateTime(start.submittedAt, 'medium')}.`
}

// Empty-tab body: warning + (when allowed) a Create button that reveals an
// inline form so the SA/admin can backfill a sound-off the guard didn't file.
// The create call goes through createGuardSoundoffAsSA — no photo / GPS, so
// admins can record the duty when the guard's phone died, signal was bad, etc.
/** What the daily report says about a DAR-owned day. The times and hours are the cell's own; the post is read when the card opens. */
function DarDayBlock({ target, surface }: { target: TargetBase; surface: DtrSoundoffSurface | null }) {
  const { detachmentId, workDate, guardId } = target
  const [post, setPost] = useState<string | null>(null)
  useEffect(() => {
    if (!surface) return
    let cancelled = false
    ;(async () => {
      try {
        const res = await loadDtrCellDarPost({ surface, detachmentId, workDate, guardId })
        if (!cancelled) setPost('ok' in res ? (res.data.filed ? res.data.post ?? '—' : 'Not available') : 'Not loaded — close and reopen to try again')
      } catch (e) {
        if (cancelled || isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'dmc:load-cell-dar-post')
        setPost(actionFailureText(e, 'Not loaded — close and reopen to try again'))
      }
    })()
    return () => { cancelled = true }
  }, [surface, detachmentId, workDate, guardId])
  return (
    <div className="px-6 pt-4 pb-2 text-sm">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">From the daily report (DAR)</h3>
      <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 text-foreground">
        <dt className="text-muted-foreground">Time in</dt>
        <dd><PhtDateTime value={target.timeIn} preset="medium" fallback="—" /></dd>
        <dt className="text-muted-foreground">Time out</dt>
        <dd><PhtDateTime value={target.timeOut} preset="medium" fallback="—" /></dd>
        <dt className="text-muted-foreground">Hours</dt>
        <dd>{target.hours ?? '—'}</dd>
        {surface && (<><dt className="text-muted-foreground">Post</dt><dd>{post ?? 'Loading…'}</dd></>)}
      </dl>
    </div>
  )
}

function PendingTab({
  type,
  canCreate,
  ownRecord,
  creating,
  hours, setHours,
  shift, setShift,
  reasonCode, setReasonCode,
  reasonDetail, setReasonDetail,
  error,
  isPending,
  onStartCreate,
  onCancelCreate,
  onSaveCreate,
  closes,
}: {
  type: 'start' | 'end'
  canCreate: boolean
  /** The viewer's own record: Create is hidden, so say why (the DTR footer notice does not render on the Sound-off pages). */
  ownRecord: boolean
  creating: boolean
  hours: string
  setHours: (v: string) => void
  shift: 'DS' | 'NS'
  setShift: (v: 'DS' | 'NS') => void
  reasonCode: ReasonCode
  setReasonCode: (v: ReasonCode) => void
  reasonDetail: string
  setReasonDetail: (v: string) => void
  error: string | null
  isPending: boolean
  onStartCreate: () => void
  onCancelCreate: () => void
  onSaveCreate: () => void
  /** File End: which Start this End will close. */
  closes: string | null
}) {
  const label = type === 'start' ? 'Start of Duty' : 'End of Duty'
  return (
    <div className="space-y-3">
      <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
        ⚠ {label} not yet submitted. The guard hasn&apos;t filed this side of the session.
      </div>

      {canCreate && closes && <p className="text-sm font-medium text-foreground">{closes}</p>}

      {!creating && ownRecord && (
        <p className="text-xs text-muted-foreground">{SOUNDOFF_SELF_BACKFILL_REFUSED_MESSAGE}</p>
      )}

      {!creating && canCreate && (
        <div>
          <button
            type="button"
            onClick={onStartCreate}
            className={`${TAP_MD} text-sm px-3 py-1.5 rounded-lg border border-slate-900 bg-slate-900 hover:bg-slate-800 text-white`}
          >
            + Create {label}
          </button>
          <p className="text-xs text-gray-500 mt-1.5">
            Files a manual sound-off on behalf of the guard. No photo or GPS — your name is recorded as the submitter and the reason becomes part of the audit trail.
          </p>
        </div>
      )}

      {creating && (
        <div className="rounded-lg border border-gray-200 bg-gray-50 p-3 space-y-3">
          {type === 'end' && (
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Hours rendered</label>
              <input
                type="number"
                step="0.25"
                min="0"
                max="48"
                value={hours}
                onChange={(e) => setHours(e.target.value)}
                className={`${TAP_MD} w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`}
              />
            </div>
          )}
          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1">Shift</label>
            <select
              value={shift}
              onChange={(e) => setShift(e.target.value as 'DS' | 'NS')}
              className={`${TAP_SELECT_MD} w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`}
            >
              <option value="DS">Day Shift (DS)</option>
              <option value="NS">Night Shift (NS)</option>
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1">Reason</label>
            <select
              value={reasonCode}
              onChange={(e) => setReasonCode(e.target.value as ReasonCode)}
              className={`${TAP_SELECT_MD} w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`}
            >
              {REASON_CODES.map((code) => (
                <option key={code} value={code}>{REASON_LABELS[code]}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1">
              Details {reasonCode === 'other' && <span className="text-red-600">*</span>}
            </label>
            <textarea
              value={reasonDetail}
              onChange={(e) => setReasonDetail(e.target.value)}
              rows={2}
              placeholder="Optional context for the manual entry"
              className={`${TAP_MD} w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`}
            />
          </div>
          {error && (
            <div className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
              {error}
            </div>
          )}
          <div className="flex gap-2 justify-end">
            <button
              type="button"
              onClick={onCancelCreate}
              className={`${TAP_MD} text-sm px-3 py-1.5 rounded-lg border border-gray-300 bg-white hover:bg-gray-100 text-gray-700`}
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={onSaveCreate}
              disabled={isPending}
              className={`${TAP_MD} text-sm px-4 py-1.5 rounded-lg font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50`}
            >
              {isPending ? 'Saving…' : `Create ${label}`}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
