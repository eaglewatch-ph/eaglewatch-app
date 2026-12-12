// app/dashboard/admin/human-resources/employees/[id]/uniform-releases/UniformReleaseForm.tsx
'use client'

import { useState, useTransition } from 'react'
import { createUniformRelease } from './actions'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import OptionListCombobox from '@/components/managed-combobox/OptionListCombobox'
import { useOptionList } from '@/components/managed-combobox/useOptionList'

const fieldBase = 'mt-0.5 block w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm'
const inputCls = cn(fieldBase, TAP_MD)
const selectCls = cn(fieldBase, TAP_SELECT_MD)
const labelCls = 'text-xs text-gray-600'

const CATEGORIES = ['shirt', 'pants', 'cap', 'shoes', 'jacket', 'accessory', 'other']

export default function UniformReleaseForm({ employeeId }: { employeeId: string }) {
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  // An Item picker write (add / rename / merge / undo) in flight: Save waits, or the old item name is submitted.
  const [itemBusy, setItemBusy] = useState(false)
  const [success, setSuccess] = useState(false)
  const list = useOptionList('uniform_item')

  return (
    <form
      action={(formData) => {
        setError(null); setSuccess(false)
        formData.set('employee_id', employeeId)
        startTransition(async () => {
          const res = await createUniformRelease(formData)
          if (res.ok) setSuccess(true); else setError(res.error)
        })
      }}
      encType="multipart/form-data"
      className="rounded border border-gray-200 bg-white p-4 space-y-3"
    >
      <h3 className="text-sm font-medium text-gray-700">Issue uniform item</h3>

      <div className="grid grid-cols-3 gap-3">
        <div>
          <label htmlFor="uniform-item-name" className={labelCls}>
            Item name *
          </label>
          <OptionListCombobox
            listKey="uniform_item"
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

      {error && <p className="text-xs text-red-600">{error}</p>}
      {success && <p className="text-xs text-green-700">Saved.</p>}

      <button type="submit" disabled={pending || itemBusy}
              className={cn('rounded bg-gray-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-gray-800 disabled:opacity-50', TAP_MD)}>
        {pending ? 'Saving…' : 'Save'}
      </button>
    </form>
  )
}
