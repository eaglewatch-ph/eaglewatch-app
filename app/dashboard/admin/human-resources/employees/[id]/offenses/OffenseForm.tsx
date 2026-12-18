'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import { createEmployeeOffense, updateEmployeeOffense } from './actions'
import type { EmployeeOffenseRow } from './queries'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import OptionListCombobox from '@/components/managed-combobox/OptionListCombobox'
import { useOptionList } from '@/components/managed-combobox/useOptionList'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

const inputCls = cn('mt-0.5 block w-full rounded border border-input px-2 py-1 text-base md:text-sm', TAP_MD)
const labelCls = 'text-xs text-muted-foreground'

type Props = {
  employeeId: string
  existing?: EmployeeOffenseRow | null
}

export default function OffenseForm({ employeeId, existing }: Props) {
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  // An Offense picker write (add / rename / merge / undo) in flight: Save waits, or the old value is submitted.
  const [offenseBusy, setOffenseBusy] = useState(false)
  const [kind, setKind] = useState<'offense' | 'warning'>(existing?.kind ?? 'offense')
  const isEdit = !!existing
  const list = useOptionList('offense')

  function handleSubmit(formData: FormData) {
    setError(null)
    formData.set('employee_id', employeeId)
    formData.set('kind', kind)
    if (isEdit && existing?.id) formData.set('id', existing.id)
    // Warnings never carry a date_served — explicitly clear it
    if (kind === 'warning') formData.delete('date_served')

    startTransition(async () => {
      const action = isEdit ? updateEmployeeOffense : createEmployeeOffense
      let res: Awaited<ReturnType<typeof action>>
      try {
        res = await action(formData)
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'offense-form:save')
        // The call itself rejected (network drop, deploy, server crash). The write may
        // have landed with only the response lost, so repaint once — but do not push.
        setError(actionFailureText(e, 'Save failed — check your connection and try again.'))
        // Inside the transition that locks the form: the lock holds until the probe decides.
        if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
        return
      }
      // The server answered. A returned error revalidated nothing, so it runs the refresh an earlier rejected save may still owe; an ok revalidated.
      const refreshOwed = noteServerReached()
      if (!res.ok) {
        setError(res.error)
        if (refreshOwed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
        return
      }
      // The action revalidated the employee page, so this push is the only router call
      // (no refresh) and Back/Forward show the saved record.
      router.push('?tab=offenses')
    })
  }

  return (
    <form
      // onSubmit (not action={...}) so a save that errors keeps the user's typed values:
      // React resets an action-form's fields on submit BEFORE the async action resolves.
      // method="post": a submit before hydration is a native POST, never a GET that puts the remarks etc. in the URL.
      method="post"
      onSubmit={(e) => {
        e.preventDefault()
        handleSubmit(new FormData(e.currentTarget))
      }}
      className="rounded border border-border bg-card p-4 space-y-3"
    >
      <h3 className="text-sm font-medium text-foreground">
        {isEdit ? 'Edit record' : 'Add offense / warning'}
      </h3>

      {/* Kind — segmented control */}
      <div>
        <span className={labelCls}>Type</span>
        {/* Same dark-selected pair as the Employees list's switches. */}
        <div className="mt-0.5 inline-flex gap-2">
          <Button type="button" variant={kind === 'offense' ? 'default' : 'outline'} aria-pressed={kind === 'offense'} onClick={() => setKind('offense')} className={TAP_MD}>
            Offense
          </Button>
          <Button type="button" variant={kind === 'warning' ? 'default' : 'outline'} aria-pressed={kind === 'warning'} onClick={() => setKind('warning')} className={TAP_MD}>
            Warning
          </Button>
        </div>
      </div>

      <label className={`${labelCls} block`}>
        Date reported
        <input
          type="date"
          name="date_reported"
          defaultValue={existing?.date_reported ?? ''}
          className={inputCls}
        />
      </label>

      <div>
        <label htmlFor="offense-deviation" className={`${labelCls} block`}>
          Offense / violation *
        </label>
        <OptionListCombobox
          listKey="offense"
          id="offense-deviation"
          name="deviation"
          required
          ariaLabel="Offense / violation"
          onBusyChange={setOffenseBusy}
          placeholder={list.loading ? 'Loading…' : 'e.g. AWOL, Tardiness…'}
          defaultValue={existing?.deviation ?? ''}
          options={list.options}
          loading={list.loading}
          degraded={list.error != null}
          canAdd={list.perms.canAdd}
          canManage={list.perms.canManage}
          allowFreeText={!list.perms.canAdd}
          boundRecord={existing?.id ? { table: 'employee_offenses', id: existing.id } : undefined}
        />
      </div>

      <div>
        <span className={labelCls}>Detachment (search)</span>
        <DetachmentPicker
          name="detachment_id"
          searchOpts={{ activeOnly: false }}
          defaultValue={existing?.detachment_id ?? ''}
          defaultLabel={existing?.detachment_name ?? ''}
          placeholder="Search detachment…"
          className="mt-0.5"
        />
      </div>

      <label className={`${labelCls} block`}>
        Or type site name (for old / unmatched sites)
        <input
          name="detachment_name"
          defaultValue={existing?.detachment_name ?? ''}
          placeholder="Free-text site name"
          className={inputCls}
        />
      </label>

      {kind === 'offense' && (
        <label className={`${labelCls} block`}>
          Date served
          <input
            type="date"
            name="date_served"
            defaultValue={existing?.date_served ?? ''}
            className={inputCls}
          />
        </label>
      )}

      <label className={cn(TAP_MD, 'flex items-center gap-2 text-xs text-muted-foreground')}>
        {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
        <input
          type="checkbox"
          name="is_past_employment"
          defaultChecked={existing?.is_past_employment ?? false}
          className="h-4 w-4"
        />
        From a prior employment stint
      </label>

      <label className={`${labelCls} block`}>
        Remarks
        <textarea
          name="remarks"
          rows={3}
          defaultValue={existing?.remarks ?? ''}
          className={inputCls}
        />
      </label>

      {error && <p className="text-xs text-danger-fg">{error}</p>}

      <div className="flex items-center gap-3">
        <Button type="submit" disabled={pending || offenseBusy} className={TAP_MD}>
          {pending ? 'Saving…' : isEdit ? 'Update' : 'Save'}
        </Button>
        <Button type="button" variant="ghost" onClick={() => router.push('?tab=offenses')} className={TAP_MD}>
          Cancel
        </Button>
      </div>
    </form>
  )
}
