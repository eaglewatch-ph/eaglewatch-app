import Link from 'next/link'
import { FORM_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'
import { requireAdminSection, requireSectionEdit } from '@/lib/admin-rbac/require'
import { getFitWeights } from '@/lib/fit/settings'
import { FitSubNav } from '../FitSubNav'
import { FitWeightsForm } from './FitWeightsForm'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { PageHeading } from '@/components/ui/page-heading'
import { Panel } from '@/components/ui/panel'
import { TAP_MD } from '@/lib/ui/tap-target'

export const metadata = { title: 'Guard Fit — Settings' }


export default async function FitSettingsPage() {
  await requireAdminSection('human-resources')
  const edit = await requireSectionEdit('human-resources')
  // A lost read must not show the built-in weights as the saved ones: Save would write them over the real ones.
  const weights = await getFitWeights({ strict: true }).catch((e: unknown) => {
    console.error('[guard-fit] could not load the saved weights', { error: e })
    return null
  })
  return (
    <div className={cn(FORM_PAGE, 'py-6 space-y-4')}>
      <PageHeading title="Fit score weights" caption="How much each factor counts when scoring how well a guard fits a site. Changes apply everywhere that score is shown." />
      <FitSubNav />
      {weights ? <FitWeightsForm initial={weights} canEdit={edit.ok} /> : <LoadFailedAlert what="the saved weights" />}
      <Panel title="Prior industry experience">
        <p className="text-sm text-muted-foreground">This factor&apos;s data is loaded in bulk from past employment records.</p>
        <Link
          href="/dashboard/admin/deployment/roster-builder/work-experience-import"
          className={cn(TAP_MD, 'inline-flex items-center text-sm font-medium text-link underline underline-offset-2')}
        >
          Import work experience &rarr;
        </Link>
      </Panel>
    </div>
  )
}
