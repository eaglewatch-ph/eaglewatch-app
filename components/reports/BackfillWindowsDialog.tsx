// components/reports/BackfillWindowsDialog.tsx
//
// Admin-only bulk backfill of duty windows for a group of missing-window
// sites surfaced in a store-shifts data-quality callout. Windows are
// prefilled per site from sound-off evidence when a suggestion is passed, and
// only the missing shift is shown; no revalidatePath (one safe refresh).
// Two-step flow:
// (1) pick sites + set each site's own DS (and optional NS) window — with a
// one-click "apply to all selected" convenience row for the common uniform
// case — (2) outward confirm before applying. Calls the server action built
// for this, `backfillDutyWindows` — it independently re-gates (requireAdmin +
// requireSectionEdit('master-lists'): the key follows the duty_* data) and only
// ever fills windows that are currently blank, so a stale client selection can
// never clobber real data.
//
// Per-site (not just uniform) windows exist because store hours genuinely
// vary across sites on some clients (e.g. McDonald's) — this dialog is meant
// to be reusable there too.
//
// Evidence-ranked (spec §5.5): rows sort strong → none, only strong/some evidence is
// pre-ticked, each row says what its suggestion rests on, a site with no sound-offs
// starts BLANK (never an invented time), and the confirm step counts what was edited
// and which McDonald's stores only get one of their two shifts. The ordering, gate
// and copy rules live in lib/store-shifts/backfill-dialog-model.ts.
//
// Rendered by the caller only when the current user can edit the `master-lists`
// admin section (`canEditMasterLists` in the McDonald's / Planet Sports
// store-shifts clients, from the page's access check).

'use client'

import { useEffect, useMemo, useRef, useState, useTransition } from 'react'
import { toast } from 'sonner'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter, DialogTrigger,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import {
  backfillDutyWindows, undoBackfillDutyWindows,
} from '@/app/dashboard/admin/master-lists/stores/backfill-window-actions'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { PhtDate } from '@/components/datetime/PhtDate'
import { TAP_MD } from '@/lib/ui/tap-target'
import AskSasButton from '@/components/store-shifts/AskSasButton'
import type { BackfillSuggestion } from '@/lib/store-shifts/load-dq-fix-context'
import type { Tier } from '@/lib/store-shifts/evidence-strength'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import {
  buildItem, chipCounts, distinctStores, evidenceText, initialSelection, matchesChip, missingOf, needsHours, partitionAskSaTargets, sortSites, summarize, windowErrorOf,
  type Chip, type Missing, type SiteWindow,
} from '@/lib/store-shifts/backfill-dialog-model'

export type Site = { detId: string; store: string; region: string; suggestion?: BackfillSuggestion }
export type BackfillUndo = { token: string; label: string | null }
/** How a caller wants the dialog to open: the chip showing and exactly these stores ticked. */
export type BackfillPreset = { chip: Chip; ticked: string[] }

/** Lifted dialog state (spec §3): the coverage note owns it at a stable position, so the persistent Undo
 *  survives the note vanishing when a full fill empties the DQ list. */
export interface BackfillController {
  open: boolean
  setOpen: (open: boolean) => void
  undo: BackfillUndo | null
  setUndo: (undo: BackfillUndo | null) => void
  /** Focus target when the dialog closes (the external trigger). */
  triggerRef: React.RefObject<HTMLButtonElement | null>
}

export function useBackfillController(): BackfillController {
  const [open, setOpen] = useState(false)
  const [undo, setUndo] = useState<BackfillUndo | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  return { open, setOpen, undo, setUndo, triggerRef }
}

type Props = {
  sites: Site[]
  dayOnly: boolean
  /** Names the trigger and switches the title to "from sound-offs". */
  triggerLabel?: string
  /** With a controller the dialog renders NO trigger and NO Undo button of its own (the owner renders both). */
  controller?: BackfillController
  /** Which client the dialog sits on; set, it shows the "Ask SAs" button for stores with no sound-offs. */
  clientKey?: 'ps' | 'mcdo'
  /** Applied each time the dialog opens. Absent: the "All" chip with the evidence pre-ticks. Keep its identity stable while open. */
  preset?: BackfillPreset
}

const TIER_BADGE: Record<Tier, { label: string; className: string }> = {
  strong: { label: 'Strong', className: 'border-green-200 bg-green-50 text-green-700' },
  some: { label: 'Some', className: 'border-blue-200 bg-blue-50 text-blue-700' },
  mixed: { label: 'Mixed', className: 'border-amber-200 bg-amber-50 text-amber-700' },
  few: { label: 'Few', className: 'border-gray-200 bg-gray-50 text-gray-700' },
  none: { label: 'None', className: 'border-red-200 bg-red-50 text-red-700' },
}

/** Spec §2.1: the success toast that carries Undo stays up for 10 s (sonner's default is 4 s). */
const UNDO_TOAST_MS = 10_000

const DEFAULT_WINDOW: SiteWindow = { dsStart: '10:00', dsEnd: '22:00', nsStart: '', nsEnd: '' }

/** A site with a suggestion but nothing fillable (no missing day, and no missing
 *  night this client can use) would render a selected row with no inputs and block
 *  Review — it is dropped. Sites WITHOUT a suggestion keep the legacy behaviour. */
function isFillable(s: Site, dayOnly: boolean): boolean {
  if (!s.suggestion) return true
  return s.suggestion.missing.day || (!dayOnly && s.suggestion.missing.night)
}

/** The sites the dialog would actually offer (the isFillable filter), for a caller deciding whether to show a trigger. */
export function fillableSites(sites: Site[], dayOnly: boolean): Site[] {
  return sites.filter((s) => isFillable(s, dayOnly))
}

/** Seed a site's window: its evidence suggestion when present, else the legacy day default.
 *  With a suggestion, a shift that is not missing OR has no evidence (window null) is left
 *  BLANK — never the conventional default — and a blank pair is never sent. */
function initialWindow(s: Site): SiteWindow {
  if (!s.suggestion) return { ...DEFAULT_WINDOW }
  return {
    dsStart: s.suggestion.day?.start ?? '',
    dsEnd: s.suggestion.day?.end ?? '',
    nsStart: s.suggestion.night?.start ?? '',
    nsEnd: s.suggestion.night?.end ?? '',
  }
}

/** One editable site row: checkbox + store·region label + tier badge, an evidence
 *  line per missing shift, and up to 4 time inputs (a pair is absent, not disabled,
 *  when that shift is not missing — the NS pair is also absent when dayOnly).
 *  Top-level (NOT nested in the component) so it isn't remounted on every parent render. */
function SiteRow({
  site, window: w, missing, isSelected, needsHours: blocked, windowError, dayOnly, onToggle, onChange,
}: {
  site: Site
  window: SiteWindow
  missing: Missing
  isSelected: boolean
  /** Selected but no missing pair is complete, or a pair is over 12 h / start = end — blocks Review. */
  needsHours: boolean
  /** A complete pair that breaks the 12 h rule (names the shift): shown on the row as the reason Review is blocked. */
  windowError: string | null
  dayOnly: boolean
  onToggle: () => void
  onChange: (patch: Partial<SiteWindow>) => void
}) {
  const sg = site.suggestion
  const shifts = (['day', 'night'] as const).filter((sh) => missing[sh] && !(dayOnly && sh === 'night'))
  return (
    <li
      className={cn('space-y-1.5 rounded border border-gray-100 p-2', blocked && 'border-red-300 ring-1 ring-red-300')}
      data-needs-hours={blocked ? 'true' : undefined}
    >
      <div className="flex items-center gap-2 text-sm">
        {/* tap-ok: native checkbox — the sibling <label> below (htmlFor) carries TAP_MD and forwards the tap */}
        <input
          type="checkbox"
          id={`bf-site-${site.detId}`}
          checked={isSelected}
          onChange={onToggle}
        />
        <label htmlFor={`bf-site-${site.detId}`} className={cn(TAP_MD, 'block cursor-pointer')}>
          {site.store} <span className="text-gray-400">· {site.region}</span>
        </label>
        {sg ? (
          <Badge variant="outline" className={TIER_BADGE[sg.strength].className}>{TIER_BADGE[sg.strength].label}</Badge>
        ) : null}
      </div>
      {sg ? (
        <div className="space-y-0.5 pl-6">
          {shifts.map((sh) => {
            const c = sg.evidence[sh]
            if (!c) return null
            return (
              <p key={sh} className="text-xs text-gray-500">
                <span className="font-medium">{sh === 'day' ? 'Day' : 'Night'}:</span>{' '}
                {evidenceText(c, sh, sg[sh])}
                {c.lastDate ? <> · last <PhtDate ymd={c.lastDate} /></> : null}
              </p>
            )
          })}
        </div>
      ) : null}
      <div className="grid grid-cols-2 gap-2 pl-6 sm:grid-cols-4">
        {missing.day ? (
          <>
            <input
              type="time"
              aria-label={`${site.store} day start`}
              value={w.dsStart}
              disabled={!isSelected}
              onChange={(e) => onChange({ dsStart: e.target.value })}
              className={cn(TAP_MD, 'w-full min-w-0 rounded border border-gray-300 px-1.5 py-1 text-base md:text-xs disabled:bg-gray-100')}
            />
            <input
              type="time"
              aria-label={`${site.store} day end`}
              value={w.dsEnd}
              disabled={!isSelected}
              onChange={(e) => onChange({ dsEnd: e.target.value })}
              className={cn(TAP_MD, 'w-full min-w-0 rounded border border-gray-300 px-1.5 py-1 text-base md:text-xs disabled:bg-gray-100')}
            />
          </>
        ) : null}
        {!dayOnly && missing.night ? (
          <>
            <input
              type="time"
              aria-label={`${site.store} night start`}
              value={w.nsStart}
              disabled={!isSelected}
              onChange={(e) => onChange({ nsStart: e.target.value })}
              className={cn(TAP_MD, 'w-full min-w-0 rounded border border-gray-300 px-1.5 py-1 text-base md:text-xs disabled:bg-gray-100')}
            />
            <input
              type="time"
              aria-label={`${site.store} night end`}
              value={w.nsEnd}
              disabled={!isSelected}
              onChange={(e) => onChange({ nsEnd: e.target.value })}
              className={cn(TAP_MD, 'w-full min-w-0 rounded border border-gray-300 px-1.5 py-1 text-base md:text-xs disabled:bg-gray-100')}
            />
          </>
        ) : null}
      </div>
      {windowError ? <p className="pl-6 text-xs text-red-700">{windowError}</p> : null}
    </li>
  )
}

/** Rate-limited actions can also return `{ error, message, retryAfter }`
 *  (no `ok` field) — prefer the friendly `message` when present, otherwise
 *  fall back to the raw `error` string. */
function errorMessage(res: unknown, fallback: string): string {
  if (res && typeof res === 'object') {
    const r = res as { message?: unknown; error?: unknown }
    if (typeof r.message === 'string' && r.message) return r.message
    if (typeof r.error === 'string' && r.error) return r.error
  }
  return fallback
}

/** Runs an undo token; shared by the dialog's toast action and the persistent Undo button. */
function useRunUndo(ctl: BackfillController) {
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()
  function runUndo(token: string) {
    startTransition(async () => {
      const res = await undoBackfillDutyWindows({ token })
      // The action returned (ok or a returned error): the server answered, so a connection-lost toast / armed retry is stale (h34).
      const owed = noteServerReached()
      if ('ok' in res && res.ok) {
        if (res.skipped > 0) {
          toast.warning(`Undone ${res.applied} store(s); ${res.skipped} skipped — changed since`)
        } else {
          toast.success(`Undone — restored ${res.applied} store${res.applied === 1 ? '' : 's'}`)
        }
        ctl.setUndo(null)
        // Awaited inside the transition: `undoPending` (the dialog's `busy`, Apply included) holds until the refreshed sites land.
        await safeRefresh({ startTransition })
      } else {
        toast.error(errorMessage(res, 'Undo failed'))
        if (owed) await safeRefresh({ startTransition }) // a returned error revalidated nothing: run the owed recovery refresh
      }
    })
  }
  return { runUndo, undoPending: pending }
}

/** The persistent "Undo last fill" button, for an owner that holds the controller (the coverage note, the To fix panel). */
export function BackfillUndoButton({ controller, buttonRef }: { controller: BackfillController; buttonRef?: React.Ref<HTMLButtonElement> }) {
  const { runUndo, undoPending } = useRunUndo(controller)
  if (!controller.undo) return null
  const { token, label } = controller.undo
  return (
    <Button ref={buttonRef} type="button" variant="ghost" size="sm" onClick={() => runUndo(token)} disabled={undoPending} className={TAP_MD}>
      {label ?? 'Undo last fill'}
    </Button>
  )
}

export default function BackfillWindowsDialog({ sites: allSites, dayOnly, triggerLabel, controller, clientKey, preset }: Props) {
  const safeRefresh = useSafeRefresh()
  const fillable = useMemo(() => fillableSites(allSites, dayOnly), [allSites, dayOnly])
  // The form resets when the CONTENT of the list changes, never when the array is merely a new object:
  // a router.refresh() hands down equal-content sites with a new identity, and that must not wipe the
  // windows and ticks the admin is typing.
  const sitesKey = useMemo(() => JSON.stringify(fillable), [fillable])
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the content signature on purpose (see above)
  const sites = useMemo(() => fillable, [sitesKey])
  const local = useBackfillController()
  const ctl = controller ?? local
  const { open } = ctl
  const [step, setStep] = useState<'form' | 'confirm'>('form')
  const ordered = useMemo(() => sortSites(sites), [sites])
  const initialWindows = useMemo<Record<string, SiteWindow>>(
    () => Object.fromEntries(sites.map((s) => [s.detId, initialWindow(s)])),
    [sites],
  )
  const [chip, setChip] = useState<Chip>('all')
  const [selected, setSelected] = useState<Set<string>>(() => initialSelection(sites))
  const [windows, setWindows] = useState<Record<string, SiteWindow>>(initialWindows)
  // "Set all selected to" starts empty: a prefilled pair would overwrite every store's suggestion in one click.
  const [bulkDsStart, setBulkDsStart] = useState('')
  const [bulkDsEnd, setBulkDsEnd] = useState('')
  const [bulkNsStart, setBulkNsStart] = useState('')
  const [bulkNsEnd, setBulkNsEnd] = useState('')
  const [pending, startTransition] = useTransition()
  const { runUndo, undoPending } = useRunUndo(ctl)
  const busy = pending || undoPending
  // An Ask (or a failed Fill) while the dialog is open must not refresh (fresh server props mid-edit): the refresh is OWED. `refreshOnClose` is
  // that flag; it is cleared only when a refresh actually ran (`onRefreshed`, from ANY path: the first probe, the toast's Retry, the `online` retry).
  const refreshOnClose = useRef(false)
  const openRef = useRef(open)
  useEffect(() => {
    openRef.current = open
    if (open || !refreshOnClose.current) return
    // The repaint owed for the Ask that just sent: not silent, so a server that is down shows the connection toast (Retry, and a retry when the
    // browser comes back online) instead of leaving the list showing those sites as not asked. `skipIf` is read live when the probe settles on every
    // path, so a dialog reopened while that probe (or a later Retry / online retry) is in flight never gets the refresh under it: it is skipped, stays
    // owed here, and the next close issues it again. Nothing of other instances is touched (no noteServerReached()).
    void safeRefresh({ skipIf: () => openRef.current, onRefreshed: () => { refreshOnClose.current = false } })
  }, [open, safeRefresh])
  // A host that UNMOUNTS the dialog instead of closing it never sees the open->closed effect above, and the flag dies with the component: issue the
  // owed refresh now. The instance is already unmounted, so safeRefresh() hands it to the settler (lib/ui/safe-refresh.ts), which runs it silently.
  useEffect(() => () => { if (refreshOnClose.current) void safeRefresh() }, [safeRefresh])

  // Reset the form every time the dialog (re)opens — a stale selection/step
  // from a prior open must never carry over.
  useEffect(() => {
    if (!open) return
    setStep('form')
    setChip(preset?.chip ?? 'all')
    // Only ids still listed: the selected count must never include a store the dialog does not show.
    setSelected(preset ? new Set(preset.ticked.filter((id) => sites.some((s) => s.detId === id))) : initialSelection(sites))
    setWindows(initialWindows)
    setBulkDsStart('')
    setBulkDsEnd('')
    setBulkNsStart('')
    setBulkNsEnd('')
  }, [open, sites, initialWindows, preset])

  const selectedCount = selected.size
  const selectedSites = sites.filter((s) => selected.has(s.detId))
  // Ask the SAs of EVERY listed store with no sound-offs, whatever is ticked or filtered: those rows are
  // deliberately never pre-ticked (no evidence to fill from), so the fill selection says nothing about asking.
  const { targets: askTargets, alreadyAsked: askedPairs } = useMemo(() => partitionAskSaTargets(sites, dayOnly), [sites, dayOnly])
  const visibleSites = ordered.filter((s) => matchesChip(s, chip))
  const hiddenSelected = selectedSites.filter((s) => !matchesChip(s, chip)).length
  const counts = chipCounts(sites)

  function toggleSite(detId: string) {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(detId)) next.delete(detId); else next.add(detId)
      return next
    })
  }
  // Both act on the visible (filtered) rows only; a selected row hidden by the chip is left as it is.
  function selectAll() {
    setSelected((prev) => new Set([...prev, ...visibleSites.map((s) => s.detId)]))
  }
  function selectNone() {
    setSelected((prev) => {
      const next = new Set(prev)
      for (const s of visibleSites) next.delete(s.detId)
      return next
    })
  }

  function updateSiteWindow(detId: string, patch: Partial<SiteWindow>) {
    setWindows((prev) => ({ ...prev, [detId]: { ...prev[detId], ...patch } }))
  }

  function applyToAllSelected() {
    setWindows((prev) => {
      const next = { ...prev }
      for (const site of selectedSites) {
        // Only the shifts this site is missing — never seed a pair that would not be sent.
        const missing = missingOf(site)
        const cur = prev[site.detId] ?? initialWindow(site)
        next[site.detId] = {
          dsStart: missing.day ? bulkDsStart : cur.dsStart,
          dsEnd: missing.day ? bulkDsEnd : cur.dsEnd,
          // Night is optional in the bulk row: a blank/half pair must not wipe a site's evidence prefill.
          nsStart: missing.night && bulkNsStart && bulkNsEnd ? bulkNsStart : cur.nsStart,
          nsEnd: missing.night && bulkNsStart && bulkNsEnd ? bulkNsEnd : cur.nsEnd,
        }
      }
      return next
    })
  }

  // Do the selected sites all currently share the same window? Drives the
  // confirm-step summary copy (uniform vs custom-per-site).
  const uniformWindow = (() => {
    if (selectedSites.length === 0) return null
    const first = windows[selectedSites[0].detId]
    if (!first) return null
    const allSame = selectedSites.every((s) => {
      const w = windows[s.detId]
      return w && w.dsStart === first.dsStart && w.dsEnd === first.dsEnd
        && w.nsStart === first.nsStart && w.nsEnd === first.nsEnd
    })
    return allSame ? first : null
  })()

  function handleApply() {
    const items = selectedSites.map((s) => buildItem(s, windows[s.detId] ?? initialWindow(s), dayOnly))
    startTransition(async () => {
      let res: Awaited<ReturnType<typeof backfillDutyWindows>>
      try {
        res = await backfillDutyWindows({ items, dayOnly })
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'backfill-windows:apply')
        // Never the raw message: the action throws on every failure and production redacts it. The write may have committed (response lost), and
        // the dialog stays open, so the recovery refresh is owed to the close (never under the form being edited).
        toast.error(actionFailureText(e, 'Filling shift times failed — check your connection and try again.'))
        if (!isSignedOutRejection(e)) refreshOnClose.current = true
        return
      }
      const owed = noteServerReached() // the server answered (ok or a returned error): a stale connection-lost toast goes (h34)
      if ('ok' in res && res.ok) {
        const failedCount = res.failed?.length ?? 0
        if (res.applied === 0) {
          // R12: nothing written is never a success — no Undo of its own, but the list still refreshes.
          // The stored token from an EARLIER apply is left alone: this one wrote nothing to undo.
          toast.error(
            `Nothing filled — ${res.skipped} store(s) already had shift times or changed since${failedCount ? `, ${failedCount} failed` : ''}. Reload to see the current list.`,
          )
        } else {
          const msg = `Filled ${res.applied}, skipped ${res.skipped}${failedCount ? `, ${failedCount} failed` : ''}`
          const token = res.undo?.token ?? null
          const opts = token
            ? { duration: UNDO_TOAST_MS, action: { label: 'Undo', onClick: () => runUndo(token) } }
            : undefined
          if (res.skipped > 0 || failedCount > 0) toast.warning(msg, opts)
          else toast.success(msg, opts)
          // Only a result that carries its own undo replaces the stored one.
          // Worded here, not from the action's label: on screen it is always "fill" / "shift times".
          if (token) ctl.setUndo({ token, label: `Undo fill of ${res.applied} store${res.applied === 1 ? '' : 's'}` })
        }
        ctl.setOpen(false)
        setStep('form')
        refreshOnClose.current = false // this refresh covers anything an Ask wanted refreshed
        // Awaited inside the transition: `pending` (`busy`, Apply included) holds until the refreshed sites land, so a reopened dialog cannot apply the old list.
        await safeRefresh({ startTransition })
      } else {
        toast.error(errorMessage(res, 'Filling shift times failed'))
        // A returned error revalidated nothing, so the owed recovery refresh still runs, but on close: fresh props would wipe the open form.
        if (owed) refreshOnClose.current = true
      }
    })
  }

  // Every selected site must have at least one complete, missing, sendable pair.
  const blockedSites = selectedSites.filter((s) => needsHours(s, windows[s.detId] ?? initialWindow(s), dayOnly))
  const blockedCount = blockedSites.length
  // Blocking rows a chip hides: the red line must not point at nothing.
  const hiddenBlocked = blockedSites.filter((s) => !matchesChip(s, chip)).length
  const canReview = selectedCount > 0 && blockedCount === 0
  const summary = summarize(selectedSites, windows, initialWindows, dayOnly)

  // Nothing fillable: no trigger. Without a controller the persistent "Undo last backfill" button below
  // survives an empty list only while this component stays mounted. The DQ-group instances
  // unmount once their list empties (the refresh after a full backfill), so there the 10 s
  // Undo toast is the surviving way to undo. With a controller (the coverage note) the owner holds the
  // Undo at a stable position, so the dialog just renders nothing without sites.
  if (sites.length === 0 && (controller || !ctl.undo)) return null

  const dialog = (
      <Dialog open={open} onOpenChange={(next) => { if (!busy) ctl.setOpen(next) }}>
        {controller ? null : (
          <DialogTrigger asChild>
            <Button type="button" variant="outline" size="sm" className={TAP_MD}>{triggerLabel ?? 'Fill shift times'}</Button>
          </DialogTrigger>
        )}
        <DialogContent
          className="max-w-xl"
          onCloseAutoFocus={controller ? (e) => {
            // The trigger lives outside this component, so Radix cannot find it: hand focus back ourselves.
            if (ctl.triggerRef.current) { e.preventDefault(); ctl.triggerRef.current.focus() }
          } : undefined}
        >
          {step === 'form' ? (
            <>
              <DialogHeader>
                <DialogTitle>{triggerLabel ? 'Fill shift times from sound-offs' : 'Fill shift times'}</DialogTitle>
                <DialogDescription>
                  Saves each ticked store&apos;s blank shift times, prefilled from recent sound-off times and
                  authorized hours. Saved shift times are never overwritten.
                </DialogDescription>
              </DialogHeader>

              <div className="space-y-4">
                <div className="space-y-1.5 rounded border border-gray-200 bg-gray-50 p-3">
                  <span className="text-sm font-medium">Set all selected to</span>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1.5">
                      <label htmlFor="bf-bulk-ds-start" className="text-xs font-medium text-gray-600">Day start</label>
                      <input
                        id="bf-bulk-ds-start"
                        type="time"
                        value={bulkDsStart}
                        onChange={(e) => setBulkDsStart(e.target.value)}
                        className={cn(TAP_MD, 'w-full rounded border border-gray-300 px-2 py-1.5 text-base md:text-sm')}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label htmlFor="bf-bulk-ds-end" className="text-xs font-medium text-gray-600">Day end</label>
                      <input
                        id="bf-bulk-ds-end"
                        type="time"
                        value={bulkDsEnd}
                        onChange={(e) => setBulkDsEnd(e.target.value)}
                        className={cn(TAP_MD, 'w-full rounded border border-gray-300 px-2 py-1.5 text-base md:text-sm')}
                      />
                    </div>
                  </div>
                  {!dayOnly ? (
                    <div className="grid grid-cols-2 gap-3">
                      <div className="space-y-1.5">
                        <label htmlFor="bf-bulk-ns-start" className="text-xs font-medium text-gray-600">Night start (optional)</label>
                        <input
                          id="bf-bulk-ns-start"
                          type="time"
                          value={bulkNsStart}
                          onChange={(e) => setBulkNsStart(e.target.value)}
                          className={cn(TAP_MD, 'w-full rounded border border-gray-300 px-2 py-1.5 text-base md:text-sm')}
                        />
                      </div>
                      <div className="space-y-1.5">
                        <label htmlFor="bf-bulk-ns-end" className="text-xs font-medium text-gray-600">Night end (optional)</label>
                        <input
                          id="bf-bulk-ns-end"
                          type="time"
                          value={bulkNsEnd}
                          onChange={(e) => setBulkNsEnd(e.target.value)}
                          className={cn(TAP_MD, 'w-full rounded border border-gray-300 px-2 py-1.5 text-base md:text-sm')}
                        />
                      </div>
                    </div>
                  ) : null}
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={applyToAllSelected}
                    disabled={selectedCount === 0 || !bulkDsStart || !bulkDsEnd}
                    className={TAP_MD}
                  >
                    Apply to all selected
                  </Button>
                  <p className="text-xs text-muted-foreground">
                    {`Replaces the suggested times of the ${selectedCount} ticked store${selectedCount === 1 ? '' : 's'}.`}
                  </p>
                </div>

                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="flex flex-wrap gap-2" role="group" aria-label="Filter stores">
                      {([
                        ['all', 'All'],
                        ['strong', 'Strong evidence'],
                        ['needs', 'Needs hours'],
                      ] as const).map(([key, label]) => (
                        <button
                          key={key}
                          type="button"
                          aria-pressed={chip === key}
                          onClick={() => setChip(key)}
                          className={cn(
                            TAP_MD, 'rounded-full border px-3 text-xs',
                            chip === key ? 'border-blue-300 bg-blue-50 font-medium text-blue-700' : 'border-gray-200 text-gray-600 hover:bg-gray-50',
                          )}
                        >
                          {label} ({counts[key]})
                        </button>
                      ))}
                    </div>
                    {clientKey ? <AskSasButton client={clientKey} targets={askTargets} alreadyAsked={distinctStores(askedPairs)} onRefreshNeeded={() => { refreshOnClose.current = true }} /> : null}
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-medium">Stores ({sites.length})</span>
                    <div className="flex gap-3 text-xs">
                      <button type="button" className={cn(TAP_MD, 'text-blue-600 hover:underline')} onClick={selectAll}>Select all</button>
                      <button type="button" className={cn(TAP_MD, 'text-blue-600 hover:underline')} onClick={selectNone}>Select none</button>
                    </div>
                  </div>
                  <ul className="max-h-72 space-y-2 overflow-auto rounded border border-gray-200 p-2">
                    {visibleSites.map((s) => (
                      <SiteRow
                        key={s.detId}
                        site={s}
                        window={windows[s.detId] ?? initialWindow(s)}
                        missing={missingOf(s)}
                        isSelected={selected.has(s.detId)}
                        needsHours={selected.has(s.detId) && needsHours(s, windows[s.detId] ?? initialWindow(s), dayOnly)}
                        windowError={selected.has(s.detId) ? windowErrorOf(s, windows[s.detId] ?? initialWindow(s), dayOnly) : null}
                        dayOnly={dayOnly}
                        onToggle={() => toggleSite(s.detId)}
                        onChange={(patch) => updateSiteWindow(s.detId, patch)}
                      />
                    ))}
                  </ul>
                </div>

                <p className="text-xs text-gray-500">
                  {hiddenSelected > 0
                    ? `${selectedCount} selected (${hiddenSelected} hidden by filter)`
                    : `Will fill ${selectedCount} selected store${selectedCount === 1 ? '' : 's'}.`}
                </p>
                {blockedCount > 0 ? (
                  <p className="text-xs text-red-600">
                    <span>
                      {`${blockedCount} selected ${blockedCount === 1 ? 'store needs' : 'stores need'} hours${hiddenBlocked > 0 ? ` — ${hiddenBlocked} hidden by filter` : ''}`}
                    </span>
                    {hiddenBlocked > 0 ? (
                      <button type="button" onClick={() => setChip('all')} className={cn(TAP_MD, 'ml-2 underline')}>Show</button>
                    ) : null}
                  </p>
                ) : null}
              </div>

              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => ctl.setOpen(false)} disabled={busy} className={TAP_MD}>
                  Cancel
                </Button>
                <Button
                  type="button"
                  onClick={() => setStep('confirm')}
                  disabled={busy || !canReview}
                  className={TAP_MD}
                >
                  Review
                </Button>
              </DialogFooter>
            </>
          ) : (
            <>
              <DialogHeader>
                <DialogTitle>Confirm shift times</DialogTitle>
                <DialogDescription>One more look before this writes to the database.</DialogDescription>
              </DialogHeader>

              <div className="space-y-2 text-sm text-gray-700">
                <p>
                  {`Fill ${summary.total} store${summary.total === 1 ? '' : 's'} — ${[
                    summary.asSuggested > 0 ? `${summary.asSuggested} as suggested` : null,
                    summary.edited > 0 ? `${summary.edited} you edited` : null,
                  ].filter(Boolean).join(', ')}`}
                </p>
                {uniformWindow ? (
                  <p>
                    Apply
                    {uniformWindow.dsStart && uniformWindow.dsEnd ? (
                      <> day shift times <strong>{uniformWindow.dsStart}–{uniformWindow.dsEnd}</strong></>
                    ) : null}
                    {!dayOnly && uniformWindow.nsStart && uniformWindow.nsEnd ? (
                      <>{uniformWindow.dsStart && uniformWindow.dsEnd ? ' and' : ''} night shift times <strong>{uniformWindow.nsStart}–{uniformWindow.nsEnd}</strong></>
                    ) : null}
                    {' '}to <strong>{selectedCount}</strong> store{selectedCount === 1 ? '' : 's'}.
                  </p>
                ) : null}
                {summary.dayOnlyFills > 0 ? (
                  <p>{`${summary.dayOnlyFills} store${summary.dayOnlyFills === 1 ? ' gets' : 's get'} the day times only — night stays blank`}</p>
                ) : null}
                {summary.nightOnlyFills > 0 ? (
                  <p>{`${summary.nightOnlyFills} store${summary.nightOnlyFills === 1 ? ' gets' : 's get'} the night times only — day stays blank`}</p>
                ) : null}
                <p className="text-xs text-muted-foreground">Saved shift times are never overwritten.</p>
              </div>

              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setStep('form')} disabled={busy} className={TAP_MD}>
                  Back
                </Button>
                <Button type="button" onClick={handleApply} disabled={busy} className={TAP_MD}>
                  {pending ? 'Applying…' : 'Apply'}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
  )

  if (controller) return dialog

  return (
    <div className="flex flex-wrap items-center gap-2">
      {sites.length > 0 ? dialog : null}
      <BackfillUndoButton controller={ctl} />
    </div>
  )
}
