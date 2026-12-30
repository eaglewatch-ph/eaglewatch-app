'use client'
import { useState, useTransition } from 'react'
import { X } from 'lucide-react'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import SearchableSelect from '@/components/SearchableSelect'
import { POSITION_ORDER, POSITION_SHORT } from '@/lib/allowance/types'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import {
  addCurriculumAssignment, removeCurriculumAssignment,
  setAssignmentCadence, clearAssignmentCadence, setModuleCadence, clearModuleCadence,
  bulkSetCadence, previewCadenceImpact, previewCadenceClear,
} from './actions'
import type { CadenceClearImpact, ResumedRule } from '@/lib/training/cadence-preview'
import type { CadenceExpected } from '@/lib/training/cadence-write'
import type { CurriculumAssignmentsView, AssignmentTargetView, CurriculumModuleLite } from './loader'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'

const WHOLE_NUMBER = 'Enter a whole number of 1 or more'
/** The typed refresher interval, or null when it is not a whole number of 1 or more. */
const wholeNumber = (value: string) => (Number.isInteger(Number(value)) && Number(value) >= 1 ? Number(value) : null)
const FIELD = 'rounded-md border border-input bg-background px-2 py-1 text-base md:text-xs'

type Result = { ok: boolean; error?: string }
type ClearPreviewArgs = { moduleId?: string | null; detachmentId?: string | null; clientId?: string | null }
type SetPreviewArgs = ClearPreviewArgs & { mode: 'interval' | 'never'; value?: number | null; unit?: 'months' | 'days' | null }
/** A change to check before it is written: setting a refresher (it has a `mode`), or clearing one. */
type PreviewArgs = SetPreviewArgs | ClearPreviewArgs
type RunOpts = { label?: string; mayHaveWritten?: boolean; onSettled?: () => void }
/** `expected` is passed to a clear only: the setting its preview judged. */
type Commit = (action: (expected?: CadenceExpected) => Promise<Result>, preview?: PreviewArgs, opts?: RunOpts, checkedOn?: string) => void
/** A refused clear means the shown setting is out of date, so a returned failure re-reads. */
const CLEAR_OPTS: RunOpts = { mayHaveWritten: true }
/** `checkedOn`: a bulk change is counted on its first target only, and the box says which. */
type Box = { label: string } & (
  | { clear?: undefined; impact: { affectedGuards: number; dueNow: number; overdueNow: number }; checkedOn?: string }
  | { clear: 'track' | 'module'; impact: CadenceClearImpact }
)
type Confirm = Box & { run: () => void }
type Removal = { name: string; kind: 'client' | 'detachment' | 'position'; action: () => Promise<Result> }

export function CurriculumAssignmentPanel({ curriculumId, view, clients, shownToAll }: {
  curriculumId: string; view: CurriculumAssignmentsView; clients: { id: string; name: string }[]
  /** A track shown to all guards stays in My training when a target is removed. */
  shownToAll: boolean
}) {
  const safeRefresh = useSafeRefresh()
  const [pending, start] = useTransition()
  const [err, setErr] = useState<string | null>(null)
  const [clientId, setClientId] = useState('')
  const [confirmState, setConfirmState] = useState<Confirm | null>(null)
  const [removal, setRemoval] = useState<Removal | null>(null)

  /** Every assignment / cadence write goes through here. The actions no longer revalidatePath(),
   *  so the refresh is the ONLY repaint: once on success; on a returned failure only when the
   *  shown rows may be out of date (`mayHaveWritten` — the bulk cadence write, which can fail part
   *  way, and a clear, which is refused when the setting changed); and once
   *  when the call REJECTS (network drop, deploy), where the write may have landed with only the
   *  response lost. The recovery refreshes (a rejection, a returned failure that may have written, or
   *  a refresh owed by an earlier rejected call) go through useSafeRefresh, awaited inside the locking
   *  transition: `pending` disables every control until the probe is decided, and the cadence the
   *  admin typed stays on screen, so an unreachable server says so. */
  function doRun(action: () => Promise<Result>, { label = 'assignment', mayHaveWritten = false, onSettled }: RunOpts = {}) {
    setErr(null)
    start(async () => {
      let repaint = false
      try {
        const r = await action()
        // The server answered. These actions revalidate nothing: an ok repaints below (after the result), a
        // returned failure only when it may have written; a refresh owed by an earlier rejected call runs either way.
        const refreshOwed = noteServerReached()
        if (!r.ok) { setErr(r.error ?? 'Failed'); repaint = mayHaveWritten || refreshOwed; return }
        await safeRefresh({ startTransition: start })
      } catch (e) {
        addBreadcrumbLazy('action.rejected', `training:${label}`)
        setErr(actionFailureText(e, 'Save failed — check your connection and try again. The change may already be saved.'))
        if (!isSignedOutRejection(e)) repaint = true
      } finally {
        if (repaint) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT, startTransition: start })
        // A confirm box stays up, locked, until here: closed inside the transition, it goes when the new rows land.
        if (onSettled) start(onSettled)
      }
    })
  }

  async function readPreview(preview: PreviewArgs, checkedOn?: string): Promise<{ ok: false; error?: string } | { ok: true; box: Box; expected?: CadenceExpected }> {
    if ('mode' in preview) {
      const p = await previewCadenceImpact({ curriculumId, ...preview })
      if (!p.ok) return p
      const label = preview.mode === 'never' ? 'Stop requiring re-certification' : `Apply every ${preview.value} ${preview.unit}`
      return { ok: true, box: { impact: p.data!, checkedOn, label } }
    }
    const p = await previewCadenceClear({ curriculumId, ...preview })
    if (!p.ok) return p
    return { ok: true, expected: p.data!.expected, box: preview.moduleId
      ? { clear: 'module', impact: p.data!, label: 'Remove setting' }
      : { clear: 'track', impact: p.data!, label: 'Clear setting' } }
  }

  const commit: Commit = (action, preview, opts, checkedOn) => {
    if (!preview) { doRun(action, opts); return }
    setErr(null)
    // The preview is a read: a returned failure or a rejection writes nothing, so neither
    // refreshes, and the write action is never called.
    start(async () => {
      try {
        const p = await readPreview(preview, checkedOn)
        // The preview revalidates nothing: a refresh owed by an earlier rejected write (it may have landed) runs now.
        if (noteServerReached()) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
        if (!p.ok) { setErr(p.error ?? 'Preview failed'); return }
        setConfirmState({ ...p.box, run: () => doRun(() => action(p.expected), { ...opts, onSettled: () => setConfirmState(null) }) })
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'training:preview-cadence')
        setErr(actionFailureText(e, 'Preview failed — check your connection and try again.'))
      }
    })
  }

  return (
    <Panel title="Assignment" actions={<span className="text-xs text-muted-foreground">Reaches <span className="font-semibold tabular-nums">{view.reachCount}</span> guard{view.reachCount === 1 ? '' : 's'}</span>}>
    <div className="space-y-3">
      {!view.hasPublishedRequiredModule && (
        <p className="rounded-md bg-warning-bg px-3 py-2 text-xs text-warning-fg">Guards won&apos;t see this track until you publish a required module.</p>
      )}
      {err && <p className="text-sm text-danger-fg">{err}</p>}

      <div className="space-y-2">
        {view.positions.map((p) => (
          <div key={`p-${p.position}`} className="flex items-center gap-2 rounded-md border bg-muted px-2.5 py-1.5 text-xs">
            <span className="min-w-0 break-words">
              Position: {p.position} ({POSITION_SHORT[p.position as keyof typeof POSITION_SHORT] ?? p.position})
              <span className="text-muted-foreground"> — reaches {p.count} {p.count === 1 ? 'person' : 'people'}</span>
            </span>
            <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${p.position}`} disabled={pending} className={cn('size-7', TAP_ICON_MD)}
              onClick={() => setRemoval({ name: p.position, kind: 'position', action: () => removeCurriculumAssignment({ curriculumId, position: p.position }) })}><X aria-hidden="true" className="size-3.5" /></Button>
          </div>
        ))}
        {view.positions.length > 0 && (
          <p className="text-xs text-muted-foreground">Position targets cover the role at ANY detachment and follow each module&apos;s default refresher.</p>
        )}
        {view.clients.map((c) => (
          <TargetRow key={`c-${c.id}`} curriculumId={curriculumId} target={c} kind="client" modules={view.modules}
            pending={pending} commit={commit}
            onRemove={() => setRemoval({ name: c.name, kind: 'client', action: () => removeCurriculumAssignment({ curriculumId, clientId: c.id }) })} />
        ))}
        {view.detachments.map((d) => (
          <TargetRow key={`d-${d.id}`} curriculumId={curriculumId} target={d} kind="detachment" modules={view.modules}
            pending={pending} commit={commit}
            onRemove={() => setRemoval({ name: d.name, kind: 'detachment', action: () => removeCurriculumAssignment({ curriculumId, detachmentId: d.id }) })} />
        ))}
        {view.clients.length === 0 && view.detachments.length === 0 && view.positions.length === 0 && <span className="text-xs text-muted-foreground">No targets yet.</span>}
      </div>

      {(view.clients.length + view.detachments.length) > 1 && (
        <BulkCadenceBar
          count={view.clients.length + view.detachments.length}
          pending={pending}
          onApply={(mode, value, unit) => commit(
            () => bulkSetCadence({
              curriculumId, moduleId: null,
              targets: [...view.clients.map((c) => ({ clientId: c.id })), ...view.detachments.map((d) => ({ detachmentId: d.id }))],
              mode, value, unit,
            }),
            // Preview samples the FIRST target as a representative cohort (a full cross-target
            // count would be a much larger query); the confirm copy reflects that one target.
            view.clients[0] ? { clientId: view.clients[0].id, mode, value, unit, moduleId: null }
                            : { detachmentId: view.detachments[0].id, mode, value, unit, moduleId: null },
            // bulkSetCadence can write some targets before failing: a returned failure must repaint too.
            { label: 'bulk-cadence', mayHaveWritten: true },
            view.clients[0]?.name ?? view.detachments[0].name,
          )}
        />
      )}

      <p className="text-xs text-muted-foreground">A refresher set for a target applies to all modules in this track for guards at that client or detachment, overriding each module&apos;s default. A per-module refresher overrides just that module. &ldquo;Never re-certify&rdquo; turns the recurring refresher off for the track or module. Leave blank to keep the module defaults.</p>

      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label className="mb-1 block text-xs font-medium">Add a detachment</label>
          <DetachmentPicker name="assign_detachment" recentKey="training-assign"
            onChange={(d) => { if (d) commit(() => addCurriculumAssignment({ curriculumId, detachmentId: d.id })) }} />
        </div>
        <PositionAdder
          assigned={view.positions.map((p) => p.position)} pending={pending}
          onAdd={(position) => commit(() => addCurriculumAssignment({ curriculumId, position }))}
        />
        {/* min-w-0 on both the grid cell and the picker: a flex/grid item defaults to
            min-width:auto, so `flex-1` cannot shrink it below its widest content
            (client names reach 55 chars) — the old <select> overflowed the card by 135px
            on desktop and pushed the page into horizontal scroll below 1024px. */}
        <div className="min-w-0">
          <label htmlFor="assign-client" className="mb-1 block text-xs font-medium">Add a client (covers all its stores)</label>
          <div className="flex gap-2">
            <SearchableSelect id="assign-client" ariaLabel="Add a client" value={clientId} onChange={setClientId}
              placeholder="Select a client…" className="min-w-0 flex-1"
              options={clients.map((c) => ({ value: c.id, label: c.name }))} />
            <Button type="button" variant="outline" disabled={!clientId || pending} onClick={() => { commit(() => addCurriculumAssignment({ curriculumId, clientId })); setClientId('') }}
                    className={cn('shrink-0', TAP_MD)}>Add</Button>
          </div>
        </div>
      </div>

      {confirmState && (
        <ConfirmActionDialog
          open onOpenChange={(o) => { if (!o) setConfirmState(null) }}
          title={confirmState.clear === 'track' ? 'Clear this refresher setting?'
            : confirmState.clear === 'module' ? 'Remove this module\'s refresher setting?'
            : 'Change the refresher?'}
          description={confirmState.clear ? <ClearImpactText kind={confirmState.clear} impact={confirmState.impact} /> : <>
            This affects <span className="font-semibold tabular-nums">{confirmState.impact.affectedGuards}</span> guard{confirmState.impact.affectedGuards === 1 ? '' : 's'}
            {confirmState.impact.overdueNow > 0 && <> — <span className="font-semibold tabular-nums">{confirmState.impact.overdueNow}</span> become overdue immediately</>}
            {confirmState.impact.dueNow > 0 && <>{confirmState.impact.overdueNow > 0 ? ', ' : ' — '}<span className="font-semibold tabular-nums">{confirmState.impact.dueNow}</span> become due soon</>}.
            {confirmState.checkedOn && <> Checked on <span className="break-words font-semibold">{confirmState.checkedOn}</span> only; the other targets are not counted.</>}
          </>}
          confirmLabel={confirmState.label} pending={pending}
          pendingLabel={confirmState.clear === 'track' ? 'Clearing…' : confirmState.clear === 'module' ? 'Removing…' : 'Applying…'}
          onConfirm={confirmState.run}
        />
      )}
      {removal && (
        <ConfirmActionDialog
          open onOpenChange={(o) => { if (!o) setRemoval(null) }}
          title={`Remove ${removal.name} from this track?`}
          description={<>
            Guards reached by this target are no longer added to the track
            {shownToAll
              ? '. It stays in their My training, because the track is shown to all guards. '
              : ', and it leaves their My training unless another target covers them. '}
            Anyone already enrolled stays enrolled and keeps their progress.
            {removal.kind !== 'position' && ' Refresher settings saved for this target stay on file and still apply.'}
          </>}
          confirmLabel="Remove target" confirmVariant="destructive" pending={pending} pendingLabel="Removing…"
          onConfirm={() => doRun(removal.action, { onSettled: () => setRemoval(null) })}
        />
      )}
    </div>
    </Panel>
  )
}

function ruleText({ value, unit, source }: ResumedRule) {
  const rule = value && unit ? `every ${value} ${value === 1 ? unit.slice(0, -1) : unit}` : 'no refresher'
  if (source === 'client') return `${rule} (from the client's setting)`
  if (source === 'detachment') return `${rule} (from this detachment's setting)`
  return value ? `${rule} (module default)` : rule
}

/** The body of the box that asks before a refresher setting is cleared. Spans only: the description is a paragraph. */
function ClearImpactText({ kind, impact }: { kind: 'track' | 'module'; impact: CadenceClearImpact }) {
  const { resumes, affectedGuards, overdueNow, dueNow } = impact
  const become = (n: number) => (n === 1 ? 'becomes' : 'become')
  return (
    <>
      {resumes.length === 0 ? (
        <span className="block">{kind === 'module' ? 'This module\'s refresher stays the same.' : 'No module\'s refresher changes.'}</span>
      ) : kind === 'module' ? (
        <span className="block">After this, this module&apos;s refresher is: {ruleText(resumes[0])}.</span>
      ) : (
        <span className="block">
          After this, these modules change to:
          {resumes.map((r) => (
            <span key={`${r.value}-${r.unit}-${r.source}`} className="block">{r.modules} module{r.modules === 1 ? '' : 's'}: {ruleText(r)}</span>
          ))}
        </span>
      )}
      <span className="mt-2 block">
        {affectedGuards === 0 ? 'No guard\'s due date changes.' : <>
          This affects <span className="font-semibold tabular-nums">{affectedGuards}</span> guard{affectedGuards === 1 ? '' : 's'}
          {overdueNow > 0 && <> — <span className="font-semibold tabular-nums">{overdueNow}</span> {become(overdueNow)} overdue immediately</>}
          {dueNow > 0 && <>{overdueNow > 0 ? ', ' : ' — '}<span className="font-semibold tabular-nums">{dueNow}</span> {become(dueNow)} due soon</>}.
        </>}
      </span>
    </>
  )
}

function PositionAdder({ assigned, pending, onAdd }: {
  assigned: string[]; pending: boolean; onAdd: (position: string) => void
}) {
  const [position, setPosition] = useState('')
  const addable = POSITION_ORDER.filter((p) => !assigned.includes(p))
  return (
    <div className="min-w-0">
      <label className="mb-1 block text-xs font-medium">Add a position (role at any detachment)</label>
      <div className="flex gap-2">
        <select value={position} onChange={(e) => setPosition(e.target.value)} className={cn('min-w-0 flex-1 rounded-md border border-input bg-background px-2 py-1.5 text-base md:text-sm', TAP_SELECT_MD)}>
          <option value="">Select a position…</option>
          {addable.map((p) => <option key={p} value={p}>{p} ({POSITION_SHORT[p]})</option>)}
        </select>
        <Button type="button" variant="outline" disabled={!position || pending} onClick={() => { onAdd(position); setPosition('') }}
                className={cn('shrink-0', TAP_MD)}>Add</Button>
      </div>
    </div>
  )
}

function targetIds(kind: 'client' | 'detachment', id: string): { detachmentId?: string; clientId?: string } {
  return kind === 'client' ? { clientId: id } : { detachmentId: id }
}

function TargetRow({ curriculumId, target, kind, modules, pending, commit, onRemove }: {
  curriculumId: string; target: AssignmentTargetView; kind: 'client' | 'detachment'
  modules: CurriculumModuleLite[]; pending: boolean
  commit: Commit
  onRemove: () => void
}) {
  const ids = targetIds(kind, target.id)
  return (
    <div className="rounded-md border bg-muted px-2.5 py-1.5">
      <div className="flex items-center gap-2 text-xs font-medium">
        <span className="min-w-0 break-words">{kind === 'client' ? `Client: ${target.name}` : target.name}</span>
        <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${target.name}`} disabled={pending} onClick={onRemove}
          className={cn('size-7', TAP_ICON_MD)}><X aria-hidden="true" className="size-3.5" /></Button>
      </div>

      <CadenceEditor
        key={`track-${target.id}-${target.cadence ? target.cadence.mode + (target.cadence.value ?? '') + (target.cadence.unit ?? '') : 'none'}`}
        cadence={target.cadence} pending={pending}
        onSave={(mode, value, unit) => commit(
          () => setAssignmentCadence({ curriculumId, ...ids, mode, value, unit }),
          { ...ids, mode, value, unit, moduleId: null },
        )}
        onClear={() => commit((expected) => clearAssignmentCadence({ curriculumId, ...ids, expected: expected! }), ids, CLEAR_OPTS)}
      />

      <ModuleCadenceList
        curriculumId={curriculumId} ids={ids} modules={modules} overrides={target.moduleOverrides}
        pending={pending} commit={commit}
      />
    </div>
  )
}

function CadenceEditor({ cadence, pending, onSave, onClear }: {
  cadence: { mode: 'interval' | 'never'; value: number | null; unit: 'months' | 'days' | null } | null
  pending: boolean
  onSave: (mode: 'interval' | 'never', value: number | null, unit: 'months' | 'days' | null) => void
  onClear: () => void
}) {
  const [mode, setMode] = useState<'interval' | 'never'>(cadence?.mode ?? 'interval')
  const [value, setValue] = useState(cadence?.value?.toString() ?? '')
  const [unit, setUnit] = useState<'months' | 'days'>(cadence?.unit ?? 'months')
  const [bad, setBad] = useState(false)

  const save = () => {
    setBad(false)
    if (mode === 'never') { onSave('never', null, null); return }
    const n = wholeNumber(value)
    if (n === null) { setBad(true); return }
    onSave('interval', n, unit)
  }

  return (
    <div className="mt-1 space-y-1 text-xs">
      <span className="block text-muted-foreground">Refresher for this target:</span>
      <div className="flex flex-wrap items-center gap-2">
        <select value={mode} onChange={(e) => { setMode(e.target.value as 'interval' | 'never'); setBad(false) }}
                className={cn(FIELD, TAP_SELECT_MD)} aria-label="Refresher mode">
          <option value="interval">Every…</option>
          <option value="never">Never re-certify</option>
        </select>
        {mode === 'interval' && (
          <>
            <input type="number" min={1} value={value} onChange={(e) => { setValue(e.target.value); setBad(false) }}
                   className={cn('w-16', FIELD, TAP_MD)} aria-label="Refresher every" aria-invalid={bad} />
            <select value={unit} onChange={(e) => setUnit(e.target.value as 'months' | 'days')}
                    className={cn(FIELD, TAP_SELECT_MD)} aria-label="Refresher unit">
              <option value="months">months</option>
              <option value="days">days</option>
            </select>
          </>
        )}
        <Button type="button" variant="outline" size="sm" disabled={pending} onClick={save} className={TAP_MD}>Save</Button>
        {cadence && (
          <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onClear} className={TAP_MD}>Clear</Button>
        )}
      </div>
      {bad && <p role="alert" className="text-xs text-danger-fg">{WHOLE_NUMBER}</p>}
    </div>
  )
}

function BulkCadenceBar({ count, pending, onApply }: {
  count: number
  pending: boolean
  onApply: (mode: 'interval' | 'never', value: number | null, unit: 'months' | 'days' | null) => void
}) {
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState<'interval' | 'never'>('interval')
  const [value, setValue] = useState('')
  const [unit, setUnit] = useState<'months' | 'days'>('months')
  const [bad, setBad] = useState(false)
  const apply = () => {
    setBad(false)
    if (mode === 'never') { onApply('never', null, null); setOpen(false); return }
    const n = wholeNumber(value)
    if (n === null) { setBad(true); return }
    onApply('interval', n, unit)
    setOpen(false); setValue('')
  }
  if (!open) {
    return <Button type="button" variant="link" size="sm" onClick={() => setOpen(true)} className={cn('h-auto px-0 text-xs text-link whitespace-normal', TAP_MD)}>Set one refresher on all {count} targets…</Button>
  }
  return (
    <div className="space-y-1 rounded-md border bg-muted px-2.5 py-2 text-xs">
      <span className="block text-muted-foreground">Set all {count} targets to:</span>
      <div className="flex flex-wrap items-center gap-2">
        <select value={mode} onChange={(e) => { setMode(e.target.value as 'interval' | 'never'); setBad(false) }} className={cn(FIELD, TAP_SELECT_MD)} aria-label="Bulk refresher mode">
          <option value="interval">Every…</option>
          <option value="never">Never re-certify</option>
        </select>
        {mode === 'interval' && (
          <>
            <input type="number" min={1} value={value} onChange={(e) => { setValue(e.target.value); setBad(false) }} className={cn('w-16', FIELD, TAP_MD)} aria-label="Bulk refresher every" aria-invalid={bad} />
            <select value={unit} onChange={(e) => setUnit(e.target.value as 'months' | 'days')} className={cn(FIELD, TAP_SELECT_MD)} aria-label="Bulk refresher unit">
              <option value="months">months</option>
              <option value="days">days</option>
            </select>
          </>
        )}
        <Button type="button" variant="outline" size="sm" disabled={pending} onClick={apply} className={TAP_MD}>Apply to all</Button>
        <Button type="button" variant="ghost" size="sm" onClick={() => { setOpen(false); setBad(false) }} className={TAP_MD}>Cancel</Button>
      </div>
      {bad && <p role="alert" className="text-xs text-danger-fg">{WHOLE_NUMBER}</p>}
    </div>
  )
}

function ModuleCadenceList({ curriculumId, ids, modules, overrides, pending, commit }: {
  curriculumId: string; ids: { detachmentId?: string; clientId?: string }
  modules: CurriculumModuleLite[]; overrides: { moduleId: string; moduleTitle: string; mode: 'interval' | 'never'; value: number | null; unit: 'months' | 'days' | null }[]
  pending: boolean
  commit: Commit
}) {
  const [adding, setAdding] = useState(false)
  const [moduleId, setModuleId] = useState('')
  const [mode, setMode] = useState<'interval' | 'never'>('interval')
  const [value, setValue] = useState('')
  const [unit, setUnit] = useState<'months' | 'days'>('months')
  const [bad, setBad] = useState(false)
  const overriddenIds = new Set(overrides.map((o) => o.moduleId))
  const addable = modules.filter((m) => !overriddenIds.has(m.id))

  const add = () => {
    if (!moduleId) return
    setBad(false)
    if (mode === 'never') {
      commit(() => setModuleCadence({ curriculumId, moduleId, ...ids, mode: 'never' }),
        { ...ids, moduleId, mode: 'never' })
    } else {
      const n = wholeNumber(value)
      if (n === null) { setBad(true); return }
      commit(() => setModuleCadence({ curriculumId, moduleId, ...ids, mode: 'interval', value: n, unit }),
        { ...ids, moduleId, mode: 'interval', value: n, unit })
    }
    setAdding(false); setModuleId(''); setValue(''); setMode('interval'); setUnit('months')
  }

  return (
    <div className="mt-1 space-y-1 border-l-2 pl-3 text-xs">
      {overrides.length > 0 && (
        <ul className="space-y-0.5">
          {overrides.map((o) => (
            <li key={o.moduleId} className="flex flex-wrap items-center gap-2 text-muted-foreground">
              <span className="min-w-0 break-words font-medium text-foreground">{o.moduleTitle}:</span>
              <span>{o.mode === 'never' ? 'Never re-certify' : `every ${o.value} ${o.unit}`}</span>
              <Button type="button" variant="ghost" size="sm" disabled={pending} className={TAP_MD}
                onClick={() => commit((expected) => clearModuleCadence({ curriculumId, moduleId: o.moduleId, ...ids, expected: expected! }), { moduleId: o.moduleId, ...ids }, CLEAR_OPTS)}>Remove</Button>
            </li>
          ))}
        </ul>
      )}
      {adding ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <select value={moduleId} onChange={(e) => setModuleId(e.target.value)} className={cn('min-w-0 max-w-full', FIELD, TAP_SELECT_MD)} aria-label="Module">
              <option value="">Pick a module…</option>
              {addable.map((m) => <option key={m.id} value={m.id}>{m.title}</option>)}
            </select>
            <select value={mode} onChange={(e) => { setMode(e.target.value as 'interval' | 'never'); setBad(false) }} className={cn(FIELD, TAP_SELECT_MD)} aria-label="Module refresher mode">
              <option value="interval">Every…</option>
              <option value="never">Never re-certify</option>
            </select>
            {mode === 'interval' && (
              <>
                <input type="number" min={1} value={value} onChange={(e) => { setValue(e.target.value); setBad(false) }} className={cn('w-16', FIELD, TAP_MD)} aria-label="Module refresher every" aria-invalid={bad} />
                <select value={unit} onChange={(e) => setUnit(e.target.value as 'months' | 'days')} className={cn(FIELD, TAP_SELECT_MD)} aria-label="Module refresher unit">
                  <option value="months">months</option>
                  <option value="days">days</option>
                </select>
              </>
            )}
            <Button type="button" variant="outline" size="sm" disabled={pending || !moduleId} onClick={add} className={TAP_MD}>Add</Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => { setAdding(false); setBad(false) }} className={TAP_MD}>Cancel</Button>
          </div>
          {bad && <p role="alert" className="text-xs text-danger-fg">{WHOLE_NUMBER}</p>}
        </>
      ) : (
        addable.length > 0 && (
          <Button type="button" variant="link" size="sm" onClick={() => setAdding(true)} className={cn('h-auto px-0 text-xs text-link', TAP_MD)}>+ per-module refresher</Button>
        )
      )}
    </div>
  )
}
