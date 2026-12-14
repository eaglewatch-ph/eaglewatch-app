// app/dashboard/admin/human-resources/employees/[id]/prior-employment/PriorEmploymentEditor.tsx
'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import { outsideDaysFromRows, type PriorEmploymentRow } from '@/lib/experience/prior'
import { DAYS_PER_YEAR, OUTSIDE_YEARS_DISPLAY_MIN } from '@/lib/experience/constants'
import PriorEmploymentRowView from '@/components/admin/profile/PriorEmploymentRowView'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import ConfirmDeleteButton from '../_shared/ConfirmDeleteButton'
import { createPriorEmployment, updatePriorEmployment, deletePriorEmployment } from './actions'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const inputCls = cn('mt-0.5 block w-full rounded border border-input bg-background px-2 py-1 text-base md:text-sm', TAP_MD)
const labelCls = 'text-xs text-muted-foreground'

type ActionResult = { ok: true; id: string } | { ok: true } | { ok: false; error: string }
/** Which form an error belongs to: the add form, or the row id being edited. */
type ErrorState = { source: 'add' | string; message: string } | null

function RowFields({ row }: { row?: PriorEmploymentRow }) {
  return (
    <>
      <div className="grid grid-cols-2 gap-3">
        <label className={labelCls}>Employer *<input name="employer_name" required defaultValue={row?.employer_name ?? ''} className={inputCls} /></label>
        <label className={labelCls}>Position<input name="position" defaultValue={row?.position ?? ''} className={inputCls} /></label>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <label className={labelCls}>Start date<input type="date" name="start_date" defaultValue={row?.start_date ?? ''} className={inputCls} /></label>
        <label className={labelCls}>End date<input type="date" name="end_date" defaultValue={row?.end_date ?? ''} className={inputCls} /></label>
      </div>
      <p className="text-xs text-muted-foreground">Both dates are required for the stint to count toward experience; rows missing a date stay on file but are not counted.</p>
      <label className={cn(TAP_MD, 'flex items-center gap-2 text-xs text-muted-foreground')}>
        {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
        <input type="checkbox" name="is_security_role" defaultChecked={row ? row.is_security_role : true} className="h-4 w-4" />
        Security role (guard / security industry)
      </label>
      <label className={`${labelCls} block`}>Notes<textarea name="notes" rows={2} defaultValue={row?.notes ?? ''} className={inputCls} /></label>
    </>
  )
}

function DeleteRowButton({ employeeId, id, disabled }: {
  employeeId: string
  id: string
  /** True while a sibling create/update is in flight — freeze destructive triggers. */
  disabled: boolean
}) {
  return (
    <ConfirmDeleteButton
      what="this previous employment"
      disabled={disabled}
      action={() => {
        const fd = new FormData()
        fd.set('employee_id', employeeId)
        fd.set('id', id)
        // The server action already revalidatePath()s both routes; Next applies the revalidated tree itself.
        return deletePriorEmployment(fd)
      }}
    />
  )
}

export default function PriorEmploymentEditor({
  employeeId, rows, canEdit,
}: {
  employeeId: string
  /** null = the read failed: an alert replaces the rows and the add form (a form beside rows that did not load would risk duplicates). */
  rows: PriorEmploymentRow[] | null
  canEdit: boolean
}) {
  const [editingId, setEditingId] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<ErrorState>(null)

  const outsideYears = outsideDaysFromRows(rows ?? []) / DAYS_PER_YEAR

  function submit(
    action: (fd: FormData) => Promise<ActionResult>,
    fd: FormData,
    source: 'add' | string,
    onSuccess?: () => void,
  ) {
    setError(null)
    fd.set('employee_id', employeeId)
    startTransition(async () => {
      const res = await action(fd)
      if (!res.ok) setError({ source, message: res.error })
      else {
        toast.success('Saved')
        onSuccess?.()
        // The server action already revalidatePath()s both routes; Next
        // applies the revalidated tree from the action response itself,
        // no router.refresh() needed.
      }
    })
  }

  return (
    <div id="prior-employment" className="scroll-mt-20">
    <Panel
      title="Previous employment (outside Eagle Watch)"
      actions={outsideYears >= OUTSIDE_YEARS_DISPLAY_MIN ? (
        <span className="text-xs text-muted-foreground">Counted outside experience: <strong>+{outsideYears.toFixed(1)} yrs</strong></span>
      ) : undefined}
      className="space-y-3"
    >
      <p className="text-xs text-muted-foreground">
        Structured stints served at other employers. Stints with both dates add to the guard&rsquo;s
        &ldquo;include outside&rdquo; experience on the Experience page and profile. Overlaps among
        rows are merged; overlaps against Eagle Watch service are not clipped — encode accordingly.
      </p>

      {rows === null ? (
        <LoadFailedAlert what="the previous employment" />
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No previous employment on file.</p>
      ) : (
        <ul className="space-y-2">
          {rows.map((r) => (
            <li key={r.id} className="rounded border p-3 text-sm">
              {editingId === r.id ? (
                <form
                  // onSubmit (not action={...}) so a FAILED save keeps the user's
                  // typed values — React resets an action-form's fields on submit
                  // BEFORE the async action resolves.
                  onSubmit={(e) => {
                    e.preventDefault()
                    const fd = new FormData(e.currentTarget)
                    fd.set('id', r.id)
                    submit(updatePriorEmployment, fd, r.id, () => setEditingId(null))
                  }}
                  className="space-y-3"
                >
                  <RowFields row={r} />
                  {error?.source === r.id && (
                    <p role="alert" className="text-xs text-danger-fg">{error.message}</p>
                  )}
                  <div className="flex items-center gap-3">
                    <Button type="submit" size="sm" disabled={pending} className={TAP_MD}>
                      {pending ? 'Saving…' : 'Save row'}
                    </Button>
                    <button type="button" disabled={pending} onClick={() => { setEditingId(null); setError(null) }}
                            className={cn('inline-flex items-center text-xs text-muted-foreground hover:underline disabled:opacity-50', TAP_MD)}>Cancel</button>
                  </div>
                </form>
              ) : (
                <>
                  <PriorEmploymentRowView row={r} />
                  {canEdit && (
                    <div className="mt-2 flex items-center gap-3">
                      {/* While a save is in flight, freeze Edit/Delete on every row so the
                          in-flight success callback's setEditingId(null) can't close a
                          just-opened editor. */}
                      <button type="button" disabled={pending}
                              onClick={() => { setEditingId(r.id); setError(null) }}
                              className={cn('inline-flex items-center text-xs text-link hover:underline disabled:opacity-50', TAP_MD)}>Edit</button>
                      <DeleteRowButton employeeId={employeeId} id={r.id} disabled={pending} />
                    </div>
                  )}
                </>
              )}
            </li>
          ))}
        </ul>
      )}

      {canEdit && rows !== null && editingId === null && (
        <form
          // onSubmit (not action={...}) — see the edit form note. On success we
          // reset via the CAPTURED form element (e.currentTarget is null after
          // the await inside the transition).
          onSubmit={(e) => {
            e.preventDefault()
            const formEl = e.currentTarget
            const fd = new FormData(formEl)
            submit(createPriorEmployment, fd, 'add', () => formEl.reset())
          }}
          className="rounded border border-dashed border-input p-3 space-y-3"
        >
          <h3 className="text-sm font-medium text-foreground">Add previous employment</h3>
          <RowFields />
          {error?.source === 'add' && (
            <p role="alert" className="text-xs text-danger-fg">{error.message}</p>
          )}
          <Button type="submit" size="sm" disabled={pending} className={TAP_MD}>
            {pending ? 'Saving…' : 'Add row'}
          </Button>
        </form>
      )}
    </Panel>
    </div>
  )
}
