'use client'

import { useActionState } from 'react'
import { useEffect } from 'react'
import { toast } from 'sonner'
import { saveInspectionSharingSettings } from './actions'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const LABEL = 'block text-sm font-medium text-gray-700 mb-1'
const SELECT = 'border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500'

export default function InspectionSharingSettingsForm({
  initialEnabled,
  initialMinRole,
  canEdit = true,
}: {
  initialEnabled: boolean
  initialMinRole: 'sa' | 'admin'
  canEdit?: boolean
}) {
  const [state, formAction, isPending] = useActionState(saveInspectionSharingSettings, {})

  useEffect(() => {
    if (state?.success) toast.success('Sharing settings saved.')
    if (state?.error) toast.error(state.error)
  }, [state])

  return (
    <form action={formAction} className="space-y-6">
      <fieldset disabled={!canEdit} className="contents space-y-6">
      <section className="rounded-lg border border-gray-200 bg-white p-5 space-y-4">
        <div>
          <h2 className="text-sm font-semibold text-gray-800 mb-0.5">
            Inspection report sharing
          </h2>
          <p className="text-xs text-gray-500">
            Controls whether SA users and admins can generate public client-facing
            links to Inspection reports.
          </p>
        </div>

        <div className="flex items-start gap-3">
          {/* tap-ok: native checkbox — the sibling <label htmlFor> below carries TAP_MD and forwards the tap (trap 3: items-start row, checkbox is a replaced element, only the label-becomes-the-row answer works) */}
          <input
            id="inspection_public_sharing_enabled"
            type="checkbox"
            name="inspection_public_sharing_enabled"
            defaultChecked={initialEnabled}
            className="mt-0.5 h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
          />
          <div>
            <label htmlFor="inspection_public_sharing_enabled" className={cn(TAP_MD, 'flex items-center text-sm font-medium text-gray-700')}>
              Enable public inspection-report sharing
            </label>
            <p className="text-xs text-gray-400 mt-0.5">
              Turning sharing off immediately disables every existing public link until re-enabled.
            </p>
          </div>
        </div>

        <div>
          <label htmlFor="inspection_public_sharing_min_role" className={LABEL}>
            Minimum role to create share links
          </label>
          <select
            id="inspection_public_sharing_min_role"
            name="inspection_public_sharing_min_role"
            defaultValue={initialMinRole}
            className={cn(SELECT, TAP_SELECT_MD)}
          >
            <option value="sa">SA &amp; Admins</option>
            <option value="admin">Admins only</option>
          </select>
          <p className="mt-1 text-xs text-gray-400">
            Set to &ldquo;Admins only&rdquo; to restrict sharing to admin users (SA users will see
            an error when attempting to create or email a link).
          </p>
        </div>
      </section>

      <div className="flex gap-3">
        <button
          type="submit"
          disabled={isPending || !canEdit}
          className={cn(TAP_MD, 'px-4 py-2 bg-blue-600 text-white text-sm font-medium rounded-lg hover:bg-blue-700 disabled:opacity-50')}
        >
          {isPending ? 'Saving…' : 'Save Sharing Settings'}
        </button>
      </div>
      </fieldset>
    </form>
  )
}
