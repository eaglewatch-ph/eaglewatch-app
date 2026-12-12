import { cn } from '@/lib/utils'
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { getAwolSettings, type AwolSettings } from '@/lib/awol/settings'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { SettingsForm } from './SettingsForm'

export const metadata = { title: 'AWOL Notices — Settings' }

function SettingsHeading() {
  return (
    <PageHeading
      className="mb-4"
      title="AWOL notices — Settings"
      caption="Names and rules used on the AWOL letters and reminders."
    />
  )
}

export default async function AwolSettingsPage() {
  // awol-notices/layout.tsx guarantees an admin; saving gates on requireAdminSectionEdit('deployment') and the form follows it.
  const canEdit = canEditSection(await getAdminAccess(), 'deployment')
  let settings: AwolSettings
  try {
    settings = await getAwolSettings()
  } catch (e) {
    // No form on a failed read: an empty one, saved, would blank the names printed on every letter.
    console.error('[awol] settings', { error: e })
    return (
      <div className={cn(WIDE_PAGE, 'p-4 md:p-6')}>
        <SettingsHeading />
        <LoadFailedAlert what="the AWOL settings" />
      </div>
    )
  }
  return (
    <div className={cn(WIDE_PAGE, 'p-4 md:p-6')}>
      <SettingsHeading />
      <SettingsForm initial={settings} canEdit={canEdit} />
    </div>
  )
}
