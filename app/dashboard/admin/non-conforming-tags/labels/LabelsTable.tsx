'use client'

import { useState, useTransition } from 'react'
import { Lock } from 'lucide-react'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { createLabel, updateLabel, deleteLabel } from '../actions'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Panel } from '@/components/ui/panel'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { normalizeOptionLabel } from '@/lib/option-lists/registry'
import { NCT_LABEL_LOCKED_MESSAGE } from '../label-errors'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

export type LabelRow = {
  id: string
  label: string
  sort_order: number
  active: boolean
  tag_count: number | null   // null: the count could not be loaded
  /** System label (system_key set): code and SQL match it by name, so it can't be renamed or deleted; sort order and Active stay editable. */
  locked: boolean
}

interface LabelsTableProps {
  rows: LabelRow[]
  /**
   * Human-resources edit right (classification axis), computed server-side in
   * page.tsx via canEditSection. createLabel / updateLabel / deleteLabel all
   * pair requireSectionEdit('human-resources'), so the deny is server-backed.
   * Defaults to false so an unthreaded caller fails CLOSED.
   */
  canEdit?: boolean
}

export default function LabelsTable({ rows, canEdit = false }: LabelsTableProps) {
  const safeRefresh = useSafeRefresh()
  const [isPending, startTransition] = useTransition()
  const [errMsg, setErrMsg] = useState<string | null>(null)
  // The delete dialog owns its transition (`isPending` also drives create/update) and keeps the
  // target in its own state with a separate `open` flag, so the label name in the title does not
  // blank while Radix animates the dialog out.
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; label: string } | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [isDeleting, startDelete] = useTransition()

  // New label form state
  const [newLabel, setNewLabel] = useState('')
  const [newSort, setNewSort] = useState('0')

  // The label actions no longer revalidatePath(). A call that REJECTS (network drop, deploy)
  // is a single write that may have landed with only the response lost: say so briefly and
  // repaint once, so the table shows the truth. Returns null when it rejected (or redirected:
  // navigation is already under way, so no message and no repaint). `toastOnReject` mirrors the
  // message into a toast for the delete dialog, whose own surface has closed by the time it settles.
  // Every caller runs inside a transition that locks the controls, so the recovery refresh is awaited here (through the probe).
  // A RETURNED error revalidated nothing: when a rejected call earlier left a refresh owed, it runs now.
  async function settle<T>(call: () => Promise<T>, verb: string, toastOnReject = false): Promise<T | null> {
    try {
      const r = await call()
      const owed = noteServerReached()
      if (owed && r && typeof r === 'object' && 'error' in r) await safeRefresh()
      return r
    } catch (e) {
      if (isNextRedirect(e)) return null
      addBreadcrumbLazy('action.rejected', 'nc-labels:action')
      const msg = actionFailureText(e, `${verb} failed — check your connection and try again.`)
      setErrMsg(msg)
      if (toastOnReject) toast.error(msg)
      if (!isSignedOutRejection(e)) await safeRefresh()
      return null
    }
  }

  function handleUpdate(id: string, patch: { label?: string; sort_order?: number; active?: boolean }) {
    setErrMsg(null)
    startTransition(async () => {
      const r = await settle(() => updateLabel({ id, ...patch }), 'Update')
      if (!r) return
      if ('error' in r) setErrMsg(r.error)
      else await safeRefresh({ startTransition }) // awaited: the row stays locked until the refreshed rows land
    })
  }

  function handleDelete(id: string, label: string) {
    setErrMsg(null)
    setDeleteTarget({ id, label })
    setDeleteOpen(true)
  }

  function runDelete() {
    const target = deleteTarget
    if (!target) return
    startDelete(async () => {
      try {
        const r = await settle(() => deleteLabel(target.id), 'Delete', true)
        if (!r) return
        if ('error' in r) {
          setErrMsg(r.error)
          toast.error(r.error)
        } else {
          toast.success('Label deleted')
          await safeRefresh({ startTransition: startDelete }) // before the dialog closes (finally): it stays locked through the probe
        }
      } finally {
        setDeleteOpen(false)
      }
    })
  }

  function handleCreate() {
    const label = normalizeOptionLabel(newLabel)
    if (!label) return
    const sort_order = Number.parseInt(newSort, 10) || 0
    setErrMsg(null)
    startTransition(async () => {
      const r = await settle(() => createLabel({ label, sort_order }), 'Add')
      if (!r) return
      if ('error' in r) {
        setErrMsg(r.error)
      } else {
        setNewLabel('')
        setNewSort('0')
        await safeRefresh({ startTransition })
      }
    })
  }

  return (
    <div className="flex flex-col gap-4">
      {errMsg && (
        <Alert variant="destructive">
          <AlertDescription>{errMsg}</AlertDescription>
        </Alert>
      )}

      <ConfirmActionDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={`Delete label "${deleteTarget?.label ?? ''}"?`}
        description="This cannot be undone."
        confirmLabel="Delete"
        confirmVariant="destructive"
        pendingLabel="Deleting…"
        pending={isDeleting}
        onConfirm={runDelete}
      />

      {!canEdit && (
        <div className="rounded-lg border bg-muted px-4 py-2 text-sm text-muted-foreground">
          Read-only — your classification can&rsquo;t edit Human Resources. Labels are shown for reference.
        </div>
      )}

      {/* Every control below is a native input/button with no createPortal, so
          the disabled fieldset reaches all of them; `contents` keeps the layout
          untouched. The Action column and the Add Label panel are dropped
          outright rather than disabled — they are pure write affordances with
          nothing to read. */}
      <fieldset disabled={!canEdit} className="contents">
      <div className="overflow-hidden rounded-lg border bg-card">
        {rows.length === 0 ? (
          <EmptyState kind="nothing-yet" message="No labels yet." />
        ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-primary text-primary-foreground">
                <th className="text-left px-4 py-3 text-xs font-semibold uppercase tracking-widest">Label</th>
                <th className="text-left px-3 py-3 text-xs font-semibold uppercase tracking-widest w-32">Sort Order</th>
                <th className="text-left px-3 py-3 text-xs font-semibold uppercase tracking-widest w-24">Active</th>
                <th className="text-right px-3 py-3 text-xs font-semibold uppercase tracking-widest w-32">Tags Using</th>
                {canEdit && (
                  <th className="text-right px-3 py-3 text-xs font-semibold uppercase tracking-widest w-28">Action</th>
                )}
              </tr>
            </thead>
            <tbody className="divide-y">
              {rows.map((r) => (
                <tr key={r.id} className="hover:bg-muted/50">
                  <td className="px-4 py-2">
                    {r.locked ? (
                      <span title={NCT_LABEL_LOCKED_MESSAGE} className="inline-flex items-center gap-1.5 px-2 py-1 text-base md:text-sm">
                        <Lock aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        {r.label}
                        <span className="sr-only">. {NCT_LABEL_LOCKED_MESSAGE}</span>
                      </span>
                    ) : (
                      <Input
                        type="text"
                        defaultValue={r.label}
                        onBlur={(e) => {
                          const v = normalizeOptionLabel(e.target.value)
                          // Compare against the NORMALISED original: a legacy label stored with stray spaces
                          // would otherwise "change" on every blur and log a rename that renamed nothing.
                          // Exact (case-sensitive) on purpose: a case-only edit is a real rename.
                          if (v && v !== normalizeOptionLabel(r.label)) handleUpdate(r.id, { label: v })
                        }}
                        className={TAP_MD}
                      />
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <Input
                      type="number"
                      defaultValue={r.sort_order}
                      onBlur={(e) => {
                        const v = Number.parseInt(e.target.value, 10)
                        if (Number.isFinite(v) && v !== r.sort_order) handleUpdate(r.id, { sort_order: v })
                      }}
                      className={cn(TAP_MD, 'w-24')}
                    />
                  </td>
                  <td className="px-3 py-2">
                    <label className={cn(TAP_MD, 'flex items-center justify-center')}>
                      {/* tap-ok: native checkbox — the wrapping <label> above carries TAP_MD and forwards the tap */}
                      <input
                        type="checkbox"
                        checked={r.active}
                        onChange={(e) => handleUpdate(r.id, { active: e.target.checked })}
                        className="h-4 w-4 rounded border-input accent-primary"
                      />
                    </label>
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{r.tag_count ?? (
                      <span title="Count unavailable">
                        <span aria-hidden="true">—</span>
                        <span className="sr-only">Count unavailable</span>
                      </span>
                    )}</td>
                  {canEdit && (
                    <td className="px-3 py-2 text-right">
                      {!r.locked && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => handleDelete(r.id, r.label)}
                          disabled={isPending}
                          className={TAP_MD}
                        >
                          Delete
                        </Button>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        )}
      </div>

      {canEdit && (
      <Panel title="Add label">
        <div className="flex flex-col sm:flex-row gap-2 items-end">
          <div className="flex-1 space-y-1">
            <Label htmlFor="nct-new-label">Label</Label>
            <Input
              id="nct-new-label"
              type="text"
              value={newLabel}
              onChange={(e) => setNewLabel(e.target.value)}
              placeholder="e.g. No ID"
              className={cn(TAP_MD, 'w-full')}
            />
          </div>
          <div className="w-32 space-y-1">
            <Label htmlFor="nct-new-sort">Sort order</Label>
            <Input
              id="nct-new-sort"
              type="number"
              value={newSort}
              onChange={(e) => setNewSort(e.target.value)}
              className={cn(TAP_MD, 'w-full')}
            />
          </div>
          <Button type="button" onClick={handleCreate} disabled={isPending || !newLabel.trim()} className={TAP_MD}>
            Submit
          </Button>
        </div>
      </Panel>
      )}
      </fieldset>
    </div>
  )
}
