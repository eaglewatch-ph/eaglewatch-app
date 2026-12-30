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
  bulkSetCadence, previewCadenceImpact,
} from './actions'
import type { CurriculumAssignmentsView, AssignmentTargetView, CurriculumModuleLite } from './loader'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'

type Result = { ok: boolean; error?: string }
type PreviewArgs = {
  moduleId?: string | null; detachmentId?: string | null; clientId?: string | null
  mode: 'interval' | 'never'; value?: number | null; unit?: 'months' | 'days' | null
}
type RunOpts = { label?: string; mayHaveWritten?: boolean; onSettled?: () => void }
/** `checkedOn`: a bulk change is counted on its first target only, and the box says which. */
type Confirm = { impact: { affectedGuards: number; dueNow: number; overdueNow: number }; run: () => void; label: string; checkedOn?: string }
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
   *  action may have written before failing (`mayHaveWritten` — the bulk cadence write); and once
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

  function commit(action: () => Promise<Result>, preview?: PreviewArgs, opts?: RunOpts, checkedOn?: string) {
    if (!preview) { doRun(action, opts); return }
    setErr(null)
    // The preview is a read: a returned failure or a rejection writes nothing, so neither
    // refreshes, and the write action is never called.
    start(async () => {
      try {
        const p = await previewCadenceImpact({ curriculumId, ...preview })
        // The preview revalidates nothing: a refresh owed by an earlier rejected write (it may have landed) runs now.
        if (noteServerReached()) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
        if (!p.ok) { setErr(p.error ?? 'Preview failed'); return }
        const i = p.data!
        setConfirmState({
          impact: i,
          checkedOn,
          label: preview.mode === 'never' ? 'Stop requiring re-certification' : `Apply every ${preview.value} ${preview.unit}`,
          run: () => doRun(action, { ...opts, onSettled: () => setConfirmState(null) }),
        })
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'training:preview-cadence')
        setErr(actionFailureText(e, 'Preview failed — check your connection and try again.'))
      }
    })
  }

  return (
    <div className="rounded-xl border bg-white p-4 space-y-3">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold text-slate-700">Assignment</h2>
        <span className="text-xs text-slate-500">Reaches <span className="font-semibold tabular-nums">{view.reachCount}</span> guard{view.reachCount === 1 ? '' : 's'}</span>
      </div>
      {!view.hasPublishedRequiredModule && (
        <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800">Guards won&apos;t see this track until you publish a required module.</p>
      )}
      {err && <p className="text-sm text-red-600">{err}</p>}

      <div className="space-y-2">
        {view.positions.map((p) => (
          <div key={`p-${p.position}`} className="rounded-md border bg-amber-50/60 px-2.5 py-1.5">
            <span className="inline-flex items-center gap-1 text-xs text-amber-800">
              Position: {p.position} ({POSITION_SHORT[p.position as keyof typeof POSITION_SHORT] ?? p.position})
              <span className="text-amber-600">— reaches {p.count} {p.count === 1 ? 'person' : 'people'}</span>
              <button aria-label={`Remove ${p.position}`} disabled={pending}
                className={cn('inline-flex items-center justify-center', TAP_ICON_MD)}
                onClick={() => setRemoval({ name: p.position, kind: 'position', action: () => removeCurriculumAssignment({ curriculumId, position: p.position }) })}><X className="size-3.5" /></button>
            </span>
          </div>
        ))}
        {view.positions.length > 0 && (
          <p className="text-[11px] text-amber-700/80">Position targets cover the role at ANY detachment and follow each module&apos;s default cadence.</p>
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
        {view.clients.length === 0 && view.detachments.length === 0 && view.positions.length === 0 && <span className="text-xs text-slate-400">No targets yet.</span>}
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

      <p className="text-[11px] text-slate-400">A track cadence applies to all modules in this track for guards at that client/detachment, overriding each module&apos;s default. A per-module cadence overrides just that module. &ldquo;Never&rdquo; opts the track or module out of recurring re-certification. Leave blank to inherit module defaults.</p>

      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label className="block text-xs font-medium text-slate-600 mb-1">Add a detachment</label>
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
          <label htmlFor="assign-client" className="block text-xs font-medium text-slate-600 mb-1">Add a client (covers all its stores)</label>
          <div className="flex gap-2">
            <SearchableSelect id="assign-client" ariaLabel="Add a client" value={clientId} onChange={setClientId}
              placeholder="Select a client…" className="min-w-0 flex-1"
              options={clients.map((c) => ({ value: c.id, label: c.name }))} />
            <button disabled={!clientId || pending} onClick={() => { commit(() => addCurriculumAssignment({ curriculumId, clientId })); setClientId('') }}
                    className={cn('shrink-0 rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50', TAP_MD)}>Add</button>
          </div>
        </div>
      </div>

      {confirmState && (
        <ConfirmActionDialog
          open onOpenChange={(o) => { if (!o) setConfirmState(null) }}
          title="Change the refresher?"
          description={<>
            This affects <span className="font-semibold tabular-nums">{confirmState.impact.affectedGuards}</span> guard{confirmState.impact.affectedGuards === 1 ? '' : 's'}
            {confirmState.impact.overdueNow > 0 && <> — <span className="font-semibold tabular-nums">{confirmState.impact.overdueNow}</span> become overdue immediately</>}
            {confirmState.impact.dueNow > 0 && <>{confirmState.impact.overdueNow > 0 ? ', ' : ' — '}<span className="font-semibold tabular-nums">{confirmState.impact.dueNow}</span> become due soon</>}.
            {confirmState.checkedOn && <> Checked on <span className="break-words font-semibold">{confirmState.checkedOn}</span> only; the other targets are not counted.</>}
          </>}
          confirmLabel={confirmState.label} pending={pending} pendingLabel="Applying…"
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
  )
}

function PositionAdder({ assigned, pending, onAdd }: {
  assigned: string[]; pending: boolean; onAdd: (position: string) => void
}) {
  const [position, setPosition] = useState('')
  const addable = POSITION_ORDER.filter((p) => !assigned.includes(p))
  return (
    <div className="min-w-0">
      <label className="block text-xs font-medium text-slate-600 mb-1">Add a position (role at any detachment)</label>
      <div className="flex gap-2">
        <select value={position} onChange={(e) => setPosition(e.target.value)} className={cn('min-w-0 flex-1 rounded-md border px-2 py-1.5 text-base md:text-sm', TAP_SELECT_MD)}>
          <option value="">Select a position…</option>
          {addable.map((p) => <option key={p} value={p}>{p} ({POSITION_SHORT[p]})</option>)}
        </select>
        <button disabled={!position || pending} onClick={() => { onAdd(position); setPosition('') }}
                className={cn('shrink-0 rounded-md bg-amber-600 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50', TAP_MD)}>Add</button>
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
  commit: (action: () => Promise<Result>, preview?: PreviewArgs, opts?: RunOpts) => void
  onRemove: () => void
}) {
  const ids = targetIds(kind, target.id)
  const wrap = kind === 'client' ? 'border bg-indigo-50/40' : 'border bg-slate-50'
  return (
    <div className={`rounded-md px-2.5 py-1.5 ${wrap}`}>
      <span className={`inline-flex items-center gap-1 text-xs ${kind === 'client' ? 'text-indigo-700' : 'text-slate-700'}`}>
        {kind === 'client' ? `Client: ${target.name}` : target.name}
        <button aria-label={`Remove ${target.name}`} disabled={pending} onClick={onRemove}
          className={cn('inline-flex items-center justify-center', TAP_ICON_MD)}><X className="size-3.5" /></button>
      </span>

      <CadenceEditor
        key={`track-${target.id}-${target.cadence ? target.cadence.mode + (target.cadence.value ?? '') + (target.cadence.unit ?? '') : 'none'}`}
        cadence={target.cadence} pending={pending}
        onSave={(mode, value, unit) => commit(
          () => setAssignmentCadence({ curriculumId, ...ids, mode, value, unit }),
          { ...ids, mode, value, unit, moduleId: null },
        )}
        onClear={() => commit(() => clearAssignmentCadence({ curriculumId, ...ids }))}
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

  const save = () => {
    if (mode === 'never') { onSave('never', null, null); return }
    const n = parseInt(value, 10)
    if (!Number.isInteger(n) || n < 1) return
    onSave('interval', n, unit)
  }

  return (
    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-slate-600">
      <span className="text-slate-400">Track cadence:</span>
      <select value={mode} onChange={(e) => setMode(e.target.value as 'interval' | 'never')}
              className={cn('rounded border px-1 py-0.5 text-base md:text-xs', TAP_SELECT_MD)} aria-label="Cadence mode">
        <option value="interval">Every…</option>
        <option value="never">Never re-certify</option>
      </select>
      {mode === 'interval' && (
        <>
          <input type="number" min={1} value={value} onChange={(e) => setValue(e.target.value)}
                 className={cn('w-14 rounded border px-1.5 py-0.5 text-base md:text-xs', TAP_MD)} aria-label="Cadence value" />
          <select value={unit} onChange={(e) => setUnit(e.target.value as 'months' | 'days')}
                  className={cn('rounded border px-1 py-0.5 text-base md:text-xs', TAP_SELECT_MD)} aria-label="Cadence unit">
            <option value="months">months</option>
            <option value="days">days</option>
          </select>
        </>
      )}
      <button disabled={pending} onClick={save}
              className={cn('rounded bg-slate-700 px-2 py-0.5 text-xs font-medium text-white disabled:opacity-50', TAP_MD)}>Save</button>
      {cadence && (
        <button disabled={pending} onClick={onClear} className={cn('text-slate-400 underline', TAP_MD)}>Clear</button>
      )}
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
  const apply = () => {
    if (mode === 'never') { onApply('never', null, null); setOpen(false); return }
    const n = parseInt(value, 10)
    if (!Number.isInteger(n) || n < 1) return
    onApply('interval', n, unit)
    setOpen(false); setValue('')
  }
  if (!open) {
    return <button onClick={() => setOpen(true)} className={cn('text-xs text-indigo-600 underline', TAP_MD)}>Set one cadence on all {count} targets…</button>
  }
  return (
    <div className="rounded-md border bg-slate-50 px-2.5 py-2 flex flex-wrap items-center gap-1.5 text-xs text-slate-600">
      <span className="text-slate-500">Set all {count} targets to:</span>
      <select value={mode} onChange={(e) => setMode(e.target.value as 'interval' | 'never')} className={cn('rounded border px-1 py-0.5 text-base md:text-xs', TAP_SELECT_MD)} aria-label="Bulk cadence mode">
        <option value="interval">Every…</option>
        <option value="never">Never re-certify</option>
      </select>
      {mode === 'interval' && (
        <>
          <input type="number" min={1} value={value} onChange={(e) => setValue(e.target.value)} className={cn('w-14 rounded border px-1.5 py-0.5 text-base md:text-xs', TAP_MD)} aria-label="Bulk cadence value" />
          <select value={unit} onChange={(e) => setUnit(e.target.value as 'months' | 'days')} className={cn('rounded border px-1 py-0.5 text-base md:text-xs', TAP_SELECT_MD)} aria-label="Bulk cadence unit">
            <option value="months">months</option>
            <option value="days">days</option>
          </select>
        </>
      )}
      <button disabled={pending} onClick={apply} className={cn('rounded bg-indigo-600 px-2.5 py-0.5 font-medium text-white disabled:opacity-50', TAP_MD)}>Apply to all</button>
      <button onClick={() => setOpen(false)} className={cn('text-slate-400 underline', TAP_MD)}>cancel</button>
    </div>
  )
}

function ModuleCadenceList({ curriculumId, ids, modules, overrides, pending, commit }: {
  curriculumId: string; ids: { detachmentId?: string; clientId?: string }
  modules: CurriculumModuleLite[]; overrides: { moduleId: string; moduleTitle: string; mode: 'interval' | 'never'; value: number | null; unit: 'months' | 'days' | null }[]
  pending: boolean
  commit: (action: () => Promise<Result>, preview?: PreviewArgs, opts?: RunOpts) => void
}) {
  const [adding, setAdding] = useState(false)
  const [moduleId, setModuleId] = useState('')
  const [mode, setMode] = useState<'interval' | 'never'>('interval')
  const [value, setValue] = useState('')
  const [unit, setUnit] = useState<'months' | 'days'>('months')
  const overriddenIds = new Set(overrides.map((o) => o.moduleId))
  const addable = modules.filter((m) => !overriddenIds.has(m.id))

  const add = () => {
    if (!moduleId) return
    if (mode === 'never') {
      commit(() => setModuleCadence({ curriculumId, moduleId, ...ids, mode: 'never' }),
        { ...ids, moduleId, mode: 'never' })
    } else {
      const n = parseInt(value, 10)
      if (!Number.isInteger(n) || n < 1) return
      commit(() => setModuleCadence({ curriculumId, moduleId, ...ids, mode: 'interval', value: n, unit }),
        { ...ids, moduleId, mode: 'interval', value: n, unit })
    }
    setAdding(false); setModuleId(''); setValue(''); setMode('interval'); setUnit('months')
  }

  return (
    <div className="mt-1 pl-3 border-l-2 border-slate-200 space-y-1">
      {overrides.length > 0 && (
        <ul className="space-y-0.5">
          {overrides.map((o) => (
            <li key={o.moduleId} className="flex items-center gap-1.5 text-[11px] text-slate-500">
              <span className="font-medium text-slate-600">{o.moduleTitle}:</span>
              <span>{o.mode === 'never' ? 'Never re-certify' : `every ${o.value} ${o.unit}`}</span>
              <button disabled={pending} className={cn('text-slate-400 underline', TAP_MD)}
                onClick={() => commit(() => clearModuleCadence({ curriculumId, moduleId: o.moduleId, ...ids }))}>Remove</button>
            </li>
          ))}
        </ul>
      )}
      {adding ? (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-600">
          <select value={moduleId} onChange={(e) => setModuleId(e.target.value)} className={cn('rounded border px-1 py-0.5 text-base md:text-[11px]', TAP_SELECT_MD)} aria-label="Module">
            <option value="">Pick a module…</option>
            {addable.map((m) => <option key={m.id} value={m.id}>{m.title}</option>)}
          </select>
          <select value={mode} onChange={(e) => setMode(e.target.value as 'interval' | 'never')} className={cn('rounded border px-1 py-0.5 text-base md:text-[11px]', TAP_SELECT_MD)} aria-label="Module cadence mode">
            <option value="interval">Every…</option>
            <option value="never">Never</option>
          </select>
          {mode === 'interval' && (
            <>
              <input type="number" min={1} value={value} onChange={(e) => setValue(e.target.value)} className={cn('w-12 rounded border px-1 py-0.5 text-base md:text-[11px]', TAP_MD)} aria-label="Module cadence value" />
              <select value={unit} onChange={(e) => setUnit(e.target.value as 'months' | 'days')} className={cn('rounded border px-1 py-0.5 text-base md:text-[11px]', TAP_SELECT_MD)} aria-label="Module cadence unit">
                <option value="months">months</option>
                <option value="days">days</option>
              </select>
            </>
          )}
          <button disabled={pending || !moduleId} onClick={add} className={cn('rounded bg-slate-700 px-2 py-0.5 text-[11px] font-medium text-white disabled:opacity-50', TAP_MD)}>Add</button>
          <button onClick={() => setAdding(false)} className={cn('text-slate-400 underline', TAP_MD)}>cancel</button>
        </div>
      ) : (
        addable.length > 0 && (
          <button onClick={() => setAdding(true)} className={cn('text-[11px] text-indigo-600 underline', TAP_MD)}>+ per-module cadence</button>
        )
      )}
    </div>
  )
}
