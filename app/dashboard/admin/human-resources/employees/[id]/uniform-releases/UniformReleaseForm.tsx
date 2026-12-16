// app/dashboard/admin/human-resources/employees/[id]/uniform-releases/UniformReleaseForm.tsx
'use client'

import { useState, useTransition } from 'react'
import { createUniformRelease } from './actions'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { Button } from '@/components/ui/button'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import OptionListCombobox from '@/components/managed-combobox/OptionListCombobox'
import { useOptionList } from '@/components/managed-combobox/useOptionList'

const fieldBase = 'mt-0.5 block w-full rounded border border-input px-2 py-1 text-base md:text-sm'
const inputCls = cn(fieldBase, TAP_MD)
const selectCls = cn(fieldBase, TAP_SELECT_MD)
const labelCls = 'text-xs text-muted-foreground'

const CATEGORIES = ['shirt', 'pants', 'cap', 'shoes', 'jacket', 'accessory', 'other']

export default function UniformReleaseForm({ employeeId }: { employeeId: string }) {
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  // An Item picker write (add / rename / merge / undo) in flight: Save waits, or the old item name is submitted.
  const [itemBusy, setItemBusy] = useState(false)
  const [success, setSuccess] = useState(false)
  // form.reset() does not clear the Item picker (its pick lives in React state), so the pick is controlled here and cleared
  // after a save. Not a remount: that would also drop items added or renamed in the picker during this visit.
  const [itemName, setItemName] = useState('')
  const list = useOptionList('uniform_item')

  return (
    <form
      // onSubmit (not action={...}) so a FAILED save keeps the typed values and the chosen file: React resets an
      // action-form's fields on submit, before the async action resolves. Reset the captured form only on ok.
      onSubmit={(e) => {
        e.preventDefault()
        const formEl = e.currentTarget
        const formData = new FormData(formEl)
        setError(null); setSuccess(false)
        formData.set('employee_id', employeeId)
        startTransition(async () => {
          let res: Awaited<ReturnType<typeof createUniformRelease>>
          try {
            res = await createUniformRelease(formData)
          } catch (e) {
            addBreadcrumbLazy('action.rejected', 'uniform-release-form:save')
            // The call itself rejected (network drop, deploy, server crash). The save may have landed with only the reply lost, so re-read once.
            setError(actionFailureText(e, maybeDoneText('Save', 'saved')))
            // Inside the transition that locks the form: the lock holds until the probe decides.
            if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
            return
          }
          // The server answered. A returned error revalidated nothing, so it runs the refresh an earlier rejected save may still owe; an ok revalidated.
          const refreshOwed = noteServerReached()
          if (res.ok) {
            setSuccess(true)
            formEl.reset()
            setItemName('')
            return
          }
          setError(res.error)
          if (refreshOwed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
        })
      }}
      encType="multipart/form-data"
      className="rounded border border-border bg-card p-4"
    >
      {/* Locks every field while the save runs, so nothing typed meanwhile is lost to the reset. The FormData was read in onSubmit, before this goes disabled; the Item picker has no disabled prop, but a disabled fieldset disables its controls. */}
      <fieldset disabled={pending} className="m-0 min-w-0 space-y-3 border-0 p-0">
        <h3 className="text-sm font-medium text-foreground">Issue uniform item</h3>

        <div className="grid grid-cols-3 gap-3">
          <div>
            <label htmlFor="uniform-item-name" className={labelCls}>
              Item name *
            </label>
            <OptionListCombobox
              listKey="uniform_item"
              value={itemName}
              onChange={(v) => setItemName(v)}
              id="uniform-item-name"
              name="item_name"
              required
              ariaLabel="Item name"
              onBusyChange={setItemBusy}
              placeholder={list.loading ? 'Loading…' : '— Select —'}
              options={list.options}
              loading={list.loading}
              degraded={list.error != null}
              canAdd={list.perms.canAdd}
              canManage={list.perms.canManage}
              allowFreeText={!list.perms.canAdd}
            />
          </div>
          <label className={labelCls}>
            Category
            <select name="item_category" defaultValue="" className={selectCls}>
              <option value="">—</option>
              {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
          <label className={labelCls}>Size<input name="size" className={inputCls} /></label>
        </div>
        <div className="grid grid-cols-3 gap-3">
          <label className={labelCls}>Quantity *<input type="number" name="quantity" min={1} step={1} defaultValue={1} required className={inputCls} /></label>
          <label className={labelCls}>Unit value (₱)<input type="number" name="unit_value" min={0} step="0.01" className={inputCls} /></label>
          <label className={labelCls}>Issued at *<input type="date" name="issued_at" required className={inputCls} /></label>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <label className={labelCls}>Condition on issue<input name="condition_on_issue" className={inputCls} placeholder="e.g. new" /></label>
        </div>
        <label className={`${labelCls} block`}>Remarks<textarea name="remarks" rows={2} className={inputCls} /></label>

        <label className={`${labelCls} block`}>
          Acknowledgment receipt (PDF, JPG, PNG, ≤5 MB)
          <input type="file" name="attachment" accept="application/pdf,image/jpeg,image/png,image/webp" className={cn('mt-0.5 block w-full text-sm', TAP_MD)} />
        </label>

        {error && <p className="text-xs text-danger-fg">{error}</p>}
        {success && <p className="text-xs text-success-fg">Saved.</p>}

        <Button type="submit" disabled={pending || itemBusy} className={TAP_MD}>
          {pending ? 'Saving…' : 'Save'}
        </Button>
      </fieldset>
    </form>
  )
}
