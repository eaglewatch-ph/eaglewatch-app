import { createClient } from '@/lib/supabase/server'
import UirSharingSettingsForm from '@/app/dashboard/admin/settings/UirSharingSettingsForm'
import CiSharingSettingsForm from '@/app/dashboard/admin/settings/CiSharingSettingsForm'
import InspectionSharingSettingsForm from '@/app/dashboard/admin/settings/InspectionSharingSettingsForm'
import { UIR_SHARING_ENABLED_KEY, UIR_SHARING_MIN_ROLE_KEY } from '@/lib/uir/sharing-settings'
import { CI_SHARING_ENABLED_KEY, CI_SHARING_MIN_ROLE_KEY } from '@/lib/critical-incidents/sharing-settings'
import { INSPECTION_SHARING_ENABLED_KEY, INSPECTION_SHARING_MIN_ROLE_KEY } from '@/lib/inspections/sharing-settings'

/** The Settings tab of the Share Links hub. Renders the same three sharing-
 *  settings forms as App Settings → Link Sharing (each form is self-contained:
 *  its own useActionState + server action). The standalone settings page is
 *  unaffected. */
export default async function SettingsTab({ canEdit }: { canEdit: boolean }) {
  const supabase = await createClient()
  const { data: rows } = await supabase.from('app_settings').select('key, value')
  const map = Object.fromEntries(((rows ?? []) as { key: string; value: string }[]).map((s) => [s.key, s.value]))

  const minRole = (v: unknown): 'sa' | 'admin' => (v === 'admin' ? 'admin' : 'sa')

  return (
    <div className="max-w-2xl space-y-6">
      <p className="text-sm text-gray-500">
        Control who can generate public client-facing links, per report type. Turning a type off
        immediately disables every existing public link of that type until re-enabled.
      </p>
      <UirSharingSettingsForm
        initialEnabled={map[UIR_SHARING_ENABLED_KEY] !== 'false'}
        initialMinRole={minRole(map[UIR_SHARING_MIN_ROLE_KEY])}
        canEdit={canEdit}
      />
      <CiSharingSettingsForm
        initialEnabled={map[CI_SHARING_ENABLED_KEY] !== 'false'}
        initialMinRole={minRole(map[CI_SHARING_MIN_ROLE_KEY])}
        canEdit={canEdit}
      />
      <InspectionSharingSettingsForm
        initialEnabled={map[INSPECTION_SHARING_ENABLED_KEY] !== 'false'}
        initialMinRole={minRole(map[INSPECTION_SHARING_MIN_ROLE_KEY])}
        canEdit={canEdit}
      />
    </div>
  )
}
