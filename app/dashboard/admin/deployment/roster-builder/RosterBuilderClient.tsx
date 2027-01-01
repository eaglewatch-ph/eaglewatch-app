'use client'
import { useState, useTransition, useMemo } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import { MapPin, TriangleAlert, Info, ChevronLeft, ChevronRight, Download, Save, Loader2, Trash2 } from 'lucide-react'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Skeleton } from '@/components/ui/skeleton'
import { Card, CardContent, CardHeader } from '@/components/ui/card'
import { Progress } from '@/components/ui/progress'
import { Separator } from '@/components/ui/separator'
import { cn } from '@/lib/utils'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, loadFailedText, maybeDoneText } from '@/lib/ui/failure-text'
import { TAP_MD, TAP_ICON_MD, TAP_SLOP_FIXED_MD } from '@/lib/ui/tap-target'
import { CandidateCard } from './CandidateCard'
import { rosterToCsv } from './export-csv'
import { buildRoster, saveRosterDraft, deleteRosterDraft, listDrafts, getDraft } from './actions'
import { RosterMapDynamic } from './RosterMap.dynamic'
import type { RosterPlan, RosterCandidate, TransferMode } from '@/lib/roster/types'

const PAGE = 25

type DraftRow = {
  id: string
  name: string
  transfer_mode: string
  updated_at: string
}

interface Props {
  initialPlan: RosterPlan
  detachmentId: string
  initialDrafts: DraftRow[]
  /** Deployment edit right (page: canEditSection(access, 'deployment')). Hides save / delete
   *  draft for view-only admins; saveRosterDraft / deleteRosterDraft already refuse them. */
  canEdit: boolean
}

// ---------------------------------------------------------------------------
// Pure module-level filter — no closure captures → no eslint-disable needed
// ---------------------------------------------------------------------------

function filterCandidates(
  candidates: RosterCandidate[],
  onlyQualified: boolean,
  hideDiscipline: boolean,
): RosterCandidate[] {
  return candidates.filter((c) => {
    if (onlyQualified && c.screening != null && !c.screening.pass) return false
    if (hideDiscipline) {
      const disciplineScore = c.fit.subscores.find((s) => s.key === 'discipline')?.value ?? null
      if (disciplineScore !== null && disciplineScore < 100) return false
    }
    return true
  })
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function Banner({
  tone,
  children,
}: {
  tone: 'warn' | 'info' | 'muted'
  children: React.ReactNode
}) {
  const styles = {
    warn: 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200',
    info: 'border-blue-200 bg-blue-50 text-blue-800 dark:border-blue-900/60 dark:bg-blue-950/40 dark:text-blue-200',
    muted: 'border-border bg-muted/40 text-muted-foreground',
  }
  const icons = {
    warn: <TriangleAlert className="mt-px size-3.5 shrink-0" aria-hidden />,
    info: <Info className="mt-px size-3.5 shrink-0" aria-hidden />,
    muted: <Info className="mt-px size-3.5 shrink-0" aria-hidden />,
  }
  return (
    <div
      className={cn('flex items-start gap-2 rounded-lg border p-2.5 text-xs', styles[tone])}
      {...(tone === 'warn' ? { role: 'alert' } : {})}
    >
      {icons[tone]}
      <span>{children}</span>
    </div>
  )
}

function PaginationBar({
  page,
  pages,
  total,
  onPrev,
  onNext,
}: {
  page: number
  pages: number
  total: number
  onPrev: () => void
  onNext: () => void
}) {
  if (pages <= 1) return null
  return (
    <div className="flex items-center justify-between text-sm">
      <span className="text-xs text-muted-foreground tabular-nums">
        Page {page + 1} of {pages} · {total} candidates
      </span>
      <div className="flex gap-2">
        <Button variant="outline" size="sm" disabled={page === 0} onClick={onPrev} className={TAP_MD}>
          <ChevronLeft className="size-4" aria-hidden /> Prev
        </Button>
        <Button variant="outline" size="sm" disabled={page + 1 >= pages} onClick={onNext} className={TAP_MD}>
          Next <ChevronRight className="size-4" aria-hidden />
        </Button>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

export function RosterBuilderClient({ initialPlan, detachmentId, initialDrafts, canEdit }: Props) {
  const [plan, setPlan] = useState<RosterPlan>(initialPlan)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [transferMode, setTransferMode] = useState<TransferMode>(initialPlan.transferMode)
  const [rebuildPending, startRebuild] = useTransition()
  const [modeError, setModeError] = useState<string | null>(null)

  // Filter state
  const [onlyQualified, setOnlyQualified] = useState(false)
  const [hideDiscipline, setHideDiscipline] = useState(false)

  // Pagination
  const [availPage, setAvailPage] = useState(0)
  const [xferPage, setXferPage] = useState(0)

  // Draft state
  const [drafts, setDrafts] = useState<DraftRow[]>(initialDrafts)
  const [draftName, setDraftName] = useState('')
  const [savePending, startSave] = useTransition()
  const [saveMsg, setSaveMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const saveMsgTimer = useResetTimer()
  const [loadPending, startLoad] = useTransition()
  const [loadError, setLoadError] = useState<string | null>(null)
  const [deletePending, startDelete] = useTransition()
  // Delete-draft dialog: the target keeps its own state (cleared never on close) and `open` is a
  // separate boolean, so the title does not blank during Radix's close animation.
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)

  const { target, slots } = plan

  // ---------------------------------------------------------------------------
  // Filtered + paginated views
  // ---------------------------------------------------------------------------

  const filteredAvailable = useMemo(
    () => filterCandidates(plan.available, onlyQualified, hideDiscipline),
    [plan.available, onlyQualified, hideDiscipline],
  )
  const filteredTransfers = useMemo(
    () => filterCandidates(plan.transfers, onlyQualified, hideDiscipline),
    [plan.transfers, onlyQualified, hideDiscipline],
  )

  const availPages = Math.max(1, Math.ceil(filteredAvailable.length / PAGE))
  const xferPages = Math.max(1, Math.ceil(filteredTransfers.length / PAGE))
  const safeAvailPage = Math.min(availPage, availPages - 1)
  const safeXferPage = Math.min(xferPage, xferPages - 1)

  const pagedAvailable = filteredAvailable.slice(safeAvailPage * PAGE, safeAvailPage * PAGE + PAGE)
  const pagedTransfers = filteredTransfers.slice(safeXferPage * PAGE, safeXferPage * PAGE + PAGE)

  const selectedCount = selected.size

  // Geocode-nudge: fraction of candidates missing distance
  const allCandidates = [...plan.available, ...plan.transfers]
  const missingGeocodeFraction =
    allCandidates.length > 0
      ? allCandidates.filter((c) => c.distanceKm == null).length / allCandidates.length
      : 0

  // Bench depletion: selected available ≥ 90% of total available pool
  const selectedAvailableCount = plan.available.filter((c) => selected.has(c.guardId)).length
  const benchDepletionWarn =
    plan.available.length > 0 && selectedAvailableCount / plan.available.length >= 0.9

  // Experience-factor dormant: all candidates have null experience subscore value.
  // When the employee_work_experience table is empty, no guard earns experience points
  // and the factor silently drops out of rankings. Show a nudge so admins know
  // the import step is available.
  const experienceDormant =
    allCandidates.length > 0 &&
    allCandidates.every((c) => {
      const sub = c.fit.subscores.find((s) => s.key === 'experience')
      return sub == null || sub.value == null
    })

  // Map pins: selected candidates that have home geocodes
  const mapPins = useMemo(
    () =>
      allCandidates
        .filter(
          (c): c is RosterCandidate & { homeLat: number; homeLng: number } =>
            selected.has(c.guardId) && c.homeLat != null && c.homeLng != null,
        )
        .map((c) => ({
          id: c.guardId,
          lat: c.homeLat,
          lng: c.homeLng,
          label: c.fullName,
        })),
    [selected, allCandidates],
  )

  // Slot-fill progress (capped at 100 for the bar, raw for aria)
  const fillPct = slots.total > 0 ? Math.min(100, (selectedCount / slots.total) * 100) : 0

  // ---------------------------------------------------------------------------
  // Transfer mode toggle
  // ---------------------------------------------------------------------------

  function handleTransferModeChange(mode: TransferMode) {
    if (mode === transferMode) return
    setModeError(null)
    setTransferMode(mode)
    setAvailPage(0)
    setXferPage(0)
    startRebuild(async () => {
      try {
        const r = await buildRoster(detachmentId, mode)
        if ('error' in r) {
          setTransferMode(plan.transferMode) // back to the mode of the list still shown
          setModeError(r.error)
          return
        }
        setPlan(r.data)
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'roster-builder:transfer-mode')
        setTransferMode(plan.transferMode)
        setModeError(actionFailureText(e, loadFailedText('the roster')))
      }
    })
  }

  // ---------------------------------------------------------------------------
  // Selection toggle
  // ---------------------------------------------------------------------------

  function toggleCandidate(guardId: string) {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(guardId)) next.delete(guardId)
      else next.add(guardId)
      return next
    })
  }

  // ---------------------------------------------------------------------------
  // CSV export
  // ---------------------------------------------------------------------------

  function handleExportCsv() {
    const csv = rosterToCsv(plan)
    const blob = new Blob([csv], { type: 'text/csv' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `roster-${target.name.replace(/[^a-z0-9]/gi, '-').toLowerCase()}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  // ---------------------------------------------------------------------------
  // Save draft
  // ---------------------------------------------------------------------------

  function handleSaveDraft() {
    // While a rebuild runs, the switch shows a mode the list does not have yet.
    if (!draftName.trim() || rebuildPending) return
    saveMsgTimer.cancel()
    setSaveMsg(null)
    const selectedCandidates = allCandidates.filter((c) => selected.has(c.guardId))
    startSave(async () => {
      const r = await saveRosterDraft({
        detachmentId,
        name: draftName.trim(),
        // Use the transferMode state var (source of truth for the toggle),
        // not plan.transferMode which may lag a rebuild.
        transferMode,
        targetSnapshot: { need: target.need, slots },
        candidates: selectedCandidates.map((c) => ({
          guardId: c.guardId,
          fullName: c.fullName,
          guardCode: c.guardCode,
          group: c.group,
        })),
      })
      if ('error' in r) {
        saveMsgTimer.cancel()
        setSaveMsg({ ok: false, text: r.error })
      } else {
        setSaveMsg({ ok: true, text: 'Draft saved.' })
        saveMsgTimer.after(() => setSaveMsg(null), 3500)
        setDraftName('')
        // Refresh drafts list — guarded so a failed refresh doesn't crash the transition
        try {
          const updated = await listDrafts(detachmentId)
          setDrafts(updated)
        } catch {
          // Save already succeeded; silently skip the list refresh
        }
      }
    })
  }

  // ---------------------------------------------------------------------------
  // Load draft
  // ---------------------------------------------------------------------------

  function handleLoadDraft(draftId: string) {
    setLoadError(null)
    setModeError(null)
    startLoad(async () => {
      try {
        const r = await getDraft(draftId)
        if ('error' in r) {
          setLoadError(r.error)
          return
        }
        const draft = r.data
        // Rebuild in the draft's transfer mode; the switch moves only with the list.
        const mode = (draft.transfer_mode === 'any' ? 'any' : 'surplus') as TransferMode
        const rebuilt = await buildRoster(detachmentId, mode)
        if (!('ok' in rebuilt) || !rebuilt.ok) {
          setLoadError('error' in rebuilt ? rebuilt.error : 'Failed to rebuild roster.')
          return
        }
        setPlan(rebuilt.data)
        setTransferMode(mode)

        // Restore selected candidates from the saved JSONB
        type SavedCandidate = { guardId: string }
        const saved = Array.isArray(draft.candidates)
          ? (draft.candidates as SavedCandidate[]).map((c) => c.guardId)
          : []
        setSelected(new Set(saved))
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'roster-builder:load-draft')
        setLoadError(actionFailureText(e, loadFailedText('the draft')))
      }
    })
  }

  // ---------------------------------------------------------------------------
  // Delete draft
  // ---------------------------------------------------------------------------

  function handleDeleteDraft(draftId: string, draftName: string) {
    setDeleteTarget({ id: draftId, name: draftName })
    setDeleteOpen(true)
  }

  function runDeleteDraft() {
    const target = deleteTarget
    if (!target) return
    setLoadError(null)   // a failed attempt's inline error must not outlive a successful retry
    startDelete(async () => {
      try {
        const r = await deleteRosterDraft(target.id)
        if ('error' in r) {
          setLoadError(r.error)
          toast.error(r.error)
          return
        }
        toast.success('Draft deleted')
        // Refresh drafts list — guarded
        try {
          const updated = await listDrafts(detachmentId)
          setDrafts(updated)
        } catch {
          // Delete already succeeded; silently skip the list refresh
        }
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'roster-builder:delete-draft')
        toast.error(actionFailureText(e, maybeDoneText('Delete', 'deleted')))
        // The call itself rejected (network drop, deploy): the draft may already be deleted. `drafts` is a local
        // copy (useState(initialDrafts)), so re-read it ONCE through the same loader the success path uses — a
        // committed delete drops the row, a delete that never arrived leaves it, and a failed re-read leaves the
        // last confirmed list with the sentence above.
        try {
          setDrafts(await listDrafts(detachmentId))
        } catch {
          // keep the last confirmed list
        }
      } finally {
        setDeleteOpen(false)
      }
    })
  }

  // ---------------------------------------------------------------------------
  // Render pieces — extracted for clarity
  // ---------------------------------------------------------------------------

  /** Summary card: target info + slot-fill progress + need breakdown */
  const summaryCard = (
    <Card>
      <CardHeader className="pb-3 pt-4 px-4">
        <div className="space-y-0.5">
          <p className="text-lg font-semibold leading-tight">{target.name}</p>
          {target.clientName && (
            <p className="text-sm text-muted-foreground">{target.clientName}</p>
          )}
        </div>
        {(target.address || target.city) && (
          <p className="flex items-center gap-1 text-xs text-muted-foreground mt-1">
            <MapPin className="size-3 shrink-0" aria-hidden />
            {[target.address, target.city].filter(Boolean).join(' · ')}
          </p>
        )}
      </CardHeader>
      <CardContent className="px-4 pb-4 space-y-3">
        {/* Slot-fill progress — the page's hero KPI */}
        <div className="space-y-1.5">
          <div className="flex items-baseline justify-between gap-2">
            <p className="text-xs font-medium text-muted-foreground">Roster fill</p>
            <span className="text-xs tabular-nums text-muted-foreground">
              <span className={cn('font-semibold text-sm', selectedCount > slots.total && 'text-amber-600 dark:text-amber-400')}>
                {selectedCount}
              </span>
              {' '}of{' '}
              <span className="font-semibold text-sm">{slots.total}</span>
              {' '}selected
            </span>
          </div>
          <Progress
            value={fillPct}
            aria-label="Roster fill progress"
            aria-valuenow={selectedCount}
            aria-valuemin={0}
            aria-valuemax={slots.total}
            className={cn(
              'h-2',
              selectedCount > slots.total
                ? '[&>[data-slot=progress-indicator]]:bg-amber-500'
                : selectedCount === slots.total && slots.total > 0
                ? '[&>[data-slot=progress-indicator]]:bg-emerald-500'
                : '',
            )}
          />
        </div>

        {/* Need breakdown — 3-col mini grid */}
        {slots.total > 0 && (
          <div className="grid grid-cols-3 gap-2 rounded-lg bg-muted/40 px-3 py-2 text-center">
            <div>
              <p className="text-sm font-semibold tabular-nums text-foreground">{slots.regulars}</p>
              <p className="text-[10px] text-muted-foreground mt-0.5">Regulars</p>
            </div>
            <div>
              <p className="text-sm font-semibold tabular-nums text-foreground">{slots.relievers}</p>
              <p className="text-[10px] text-muted-foreground mt-0.5">Relievers</p>
            </div>
            <div>
              <p className="text-sm font-semibold tabular-nums text-foreground">{slots.total}</p>
              <p className="text-[10px] text-muted-foreground mt-0.5">Total</p>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  )

  /** Transfer-mode toggle + filters toolbar */
  const toolbar = (
    <div className="rounded-xl border bg-muted/20 p-3 space-y-3">
      <div>
        <p className="mb-1.5 text-xs font-medium text-muted-foreground">Transfer mode</p>
        <ToggleGroup
          type="single"
          value={transferMode}
          onValueChange={(v) => { if (v) handleTransferModeChange(v as TransferMode) }}
          variant="outline"
          size="sm"
          disabled={rebuildPending || loadPending}
          className="w-full"
        >
          <ToggleGroupItem value="surplus" aria-label="Surplus-only transfers" className={cn(TAP_MD, 'flex-1')}>
            Surplus-only
          </ToggleGroupItem>
          <ToggleGroupItem value="any" aria-label="Any on-duty transfers" className={cn(TAP_MD, 'flex-1')}>
            Any on-duty
          </ToggleGroupItem>
        </ToggleGroup>
        {modeError && (
          <p role="alert" className="mt-1.5 text-xs text-rose-600">{modeError}</p>
        )}
      </div>

      <Separator />

      <div className="space-y-2">
        <p className="text-xs font-medium text-muted-foreground">Candidate filters</p>
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <Checkbox
              id="onlyQualified"
              className={TAP_SLOP_FIXED_MD}
              checked={onlyQualified}
              onCheckedChange={(v) => { setOnlyQualified(v === true); setAvailPage(0); setXferPage(0) }}
            />
            <Label htmlFor="onlyQualified" className={cn(TAP_MD, 'cursor-pointer text-sm font-normal')}>
              Eligible only
            </Label>
          </div>
          <div className="flex items-center gap-2">
            <Checkbox
              id="hideDiscipline"
              className={TAP_SLOP_FIXED_MD}
              checked={hideDiscipline}
              onCheckedChange={(v) => { setHideDiscipline(v === true); setAvailPage(0); setXferPage(0) }}
            />
            <Label htmlFor="hideDiscipline" className={cn(TAP_MD, 'cursor-pointer text-sm font-normal')}>
              Hide discipline issues
            </Label>
          </div>
        </div>
      </div>
    </div>
  )

  /** Map card — only when target is geocoded */
  const mapCard = target.lat != null && target.lng != null ? (
    <Card>
      <CardContent className="p-0">
        <div
          className="h-[320px] overflow-hidden rounded-lg xl:h-[260px]"
          aria-label={`Map showing home locations of selected candidates near ${target.name}`}
        >
          <RosterMapDynamic
            target={{ lat: target.lat, lng: target.lng, name: target.name }}
            pins={mapPins}
          />
        </div>
      </CardContent>
    </Card>
  ) : null

  /** All banners */
  const banners = (
    <div className="space-y-2">
      {slots.total === 0 && (
        <Banner tone="muted">
          No permanent posts authorized (augmentation-only) — nothing to staff.
        </Banner>
      )}
      {!target.hasCriteria && (
        <Banner tone="warn">
          No screening criteria set — candidates aren&apos;t hard-gated.
        </Banner>
      )}
      {target.lat == null && (
        <Banner tone="warn">
          Detachment not geocoded — distance scoring degraded.
        </Banner>
      )}
      {missingGeocodeFraction > 0.4 && (
        <Banner tone="info">
          Many candidates have no home geocode — run Guard Fit → Settings → Geocode pool to improve
          distance scoring.
        </Banner>
      )}
      {experienceDormant && (
        <Banner tone="info">
          The Experience factor is inactive — no work history on file.{' '}
          {/* tap-ok: inline prose link — part of the banner's running sentence
              ("... no work history on file. Import Work Experience..."), inside
              a flex <span> with the icon; forcing 44px here would blow out the
              banner's line height mid-paragraph */}
          <Link
            href="/dashboard/admin/deployment/roster-builder/work-experience-import"
            className="font-medium underline underline-offset-2 hover:opacity-80"
          >
            Import Work Experience to activate it &rarr;
          </Link>
        </Banner>
      )}
      {benchDepletionWarn && (
        <Banner tone="warn">
          This selection would empty the available reserve pool.
        </Banner>
      )}
    </div>
  )

  /** Available + Transfers sections */
  const candidateSections = (
    <>
      {/* ── Available group ───────────────────────────────────────────────── */}
      <section aria-label="Available candidates">
        <div className="mb-3 flex items-center gap-2">
          <h3 className="font-semibold">Available</h3>
          <Badge variant="secondary" className="tabular-nums">
            {filteredAvailable.length}
          </Badge>
          {plan.available.length !== filteredAvailable.length && (
            <span className="text-xs text-muted-foreground">
              ({plan.available.length - filteredAvailable.length} hidden by filters)
            </span>
          )}
        </div>
        <p className="mb-3 text-xs text-muted-foreground -mt-1">
          Can be assigned with no impact elsewhere
        </p>

        {filteredAvailable.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed bg-muted/30 px-6 py-10 text-center">
            <p className="text-sm text-muted-foreground">No available candidates match the current filters.</p>
          </div>
        ) : (
          <div className="space-y-2">
            {pagedAvailable.map((c) => (
              <CandidateCard
                key={c.guardId}
                candidate={c}
                checked={selected.has(c.guardId)}
                onToggle={() => toggleCandidate(c.guardId)}
                showSource={false}
                canEdit={canEdit}
              />
            ))}
            <PaginationBar
              page={safeAvailPage}
              pages={availPages}
              total={filteredAvailable.length}
              onPrev={() => setAvailPage((p) => p - 1)}
              onNext={() => setAvailPage((p) => p + 1)}
            />
          </div>
        )}
      </section>

      {/* ── Transfers group ───────────────────────────────────────────────── */}
      <section aria-label="Transfer candidates">
        <div className="mb-1 flex items-center gap-2">
          <h3 className="font-semibold">Transfers</h3>
          <Badge variant="secondary" className="tabular-nums">
            {filteredTransfers.length}
          </Badge>
          {plan.transfers.length !== filteredTransfers.length && (
            <span className="text-xs text-muted-foreground">
              ({plan.transfers.length - filteredTransfers.length} hidden by filters)
            </span>
          )}
          {rebuildPending && (
            <span className="flex items-center gap-1 text-xs text-muted-foreground">
              <Loader2 className="size-3 animate-spin" aria-hidden />
              Rebuilding…
            </span>
          )}
        </div>
        <p className="mb-3 text-xs text-muted-foreground">
          Currently deployed — pulling them moves a body
        </p>

        {rebuildPending ? (
          <div className="space-y-2">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-40 w-full rounded-xl" />
            ))}
          </div>
        ) : filteredTransfers.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed bg-muted/30 px-6 py-10 text-center">
            <p className="text-sm text-muted-foreground">
              No transfers available for the selected mode.
              {transferMode === 'surplus' && ' Switch to "Any on-duty" to see all on-duty guards.'}
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            {pagedTransfers.map((c) => (
              <CandidateCard
                key={c.guardId}
                candidate={c}
                checked={selected.has(c.guardId)}
                onToggle={() => toggleCandidate(c.guardId)}
                showSource
                canEdit={canEdit}
              />
            ))}
            <PaginationBar
              page={safeXferPage}
              pages={xferPages}
              total={filteredTransfers.length}
              onPrev={() => setXferPage((p) => p - 1)}
              onNext={() => setXferPage((p) => p + 1)}
            />
          </div>
        )}
      </section>
    </>
  )

  /** Footer actions */
  const footerActions = (
    <div className="rounded-xl border bg-muted/20 p-4 space-y-4">
      <h3 className="text-sm font-semibold">Actions</h3>

      {/* CSV Export */}
      <div>
        <Button variant="outline" size="sm" onClick={handleExportCsv} className={cn('gap-2', TAP_MD)}>
          <Download className="size-4" aria-hidden />
          Export CSV
        </Button>
      </div>

      {canEdit && (<>
      <Separator />

      {/* Save draft */}
      <div className="space-y-2">
        <p className="text-xs font-medium text-muted-foreground">Save selection as draft</p>
        <div className="flex gap-2">
          <Input
            value={draftName}
            onChange={(e) => setDraftName(e.target.value)}
            placeholder="Draft name…"
            className={cn('h-8 max-w-xs text-sm', TAP_MD)}
            aria-label="Draft name"
            onKeyDown={(e) => { if (e.key === 'Enter') handleSaveDraft() }}
          />
          <Button
            size="sm"
            onClick={handleSaveDraft}
            disabled={savePending || rebuildPending || !draftName.trim()}
            className={cn('gap-1.5', TAP_MD)}
          >
            {savePending ? (
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
            ) : (
              <Save className="size-3.5" aria-hidden />
            )}
            Save
          </Button>
        </div>
        {saveMsg && (
          <p className={cn('text-xs', saveMsg.ok ? 'text-emerald-600' : 'text-rose-600')}>
            {saveMsg.text}
          </p>
        )}
      </div>
      </>)}

      {/* Load / delete draft */}
      {drafts.length > 0 && (
        <div className="space-y-2">
          <p className="text-xs font-medium text-muted-foreground">Load saved draft</p>
          <div className="flex flex-wrap gap-2">
            {drafts.map((d) => (
              <div key={d.id} className="flex items-center gap-1">
                <Button
                  variant="outline"
                  size="sm"
                  className={cn('h-7 gap-1 text-xs', TAP_MD)}
                  disabled={loadPending || deletePending || rebuildPending}
                  onClick={() => handleLoadDraft(d.id)}
                >
                  {loadPending ? (
                    <Loader2 className="size-3 animate-spin" aria-hidden />
                  ) : null}
                  {d.name}
                  <span className="text-muted-foreground">·</span>
                  <span className="text-muted-foreground capitalize">{d.transfer_mode}</span>
                </Button>
                {canEdit && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className={cn('h-7 w-7 p-0 text-muted-foreground hover:text-rose-600', TAP_ICON_MD)}
                    disabled={loadPending || deletePending}
                    onClick={() => handleDeleteDraft(d.id, d.name)}
                    aria-label={`Delete draft ${d.name}`}
                  >
                    {deletePending ? (
                      <Loader2 className="size-3 animate-spin" aria-hidden />
                    ) : (
                      <Trash2 className="size-3.5" aria-hidden />
                    )}
                  </Button>
                )}
              </div>
            ))}
          </div>
          {loadError && (
            <p className="text-xs text-rose-600">{loadError}</p>
          )}
        </div>
      )}
    </div>
  )

  // ---------------------------------------------------------------------------
  // Render — 2-column at xl:, single-column below
  // ---------------------------------------------------------------------------

  return (
    <div className="xl:grid xl:grid-cols-[1fr_380px] xl:items-start xl:gap-6">
      {/* ── Main column ────────────────────────────────────────────────────── */}
      <div className="space-y-6">
        {/* Mobile-only: summary + map + toolbar above the lists */}
        <div className="xl:hidden space-y-4">
          {summaryCard}
          {mapCard}
          {toolbar}
        </div>

        {banners}
        {candidateSections}
        {footerActions}
      </div>

      <ConfirmActionDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={`Delete draft "${deleteTarget?.name ?? ''}"?`}
        description="This cannot be undone."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={deletePending}
        onConfirm={runDeleteDraft}
      />

      {/* ── Right rail (xl+ only) — sticky ─────────────────────────────────── */}
      <aside className="hidden xl:flex xl:flex-col xl:gap-4 xl:sticky xl:top-4 xl:self-start">
        {summaryCard}
        {mapCard}
        {toolbar}
      </aside>
    </div>
  )
}
