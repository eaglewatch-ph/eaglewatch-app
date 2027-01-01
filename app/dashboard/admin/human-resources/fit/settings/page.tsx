import Link from 'next/link'
import { FORM_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'
import { requireAdminSection, requireSectionEdit } from '@/lib/admin-rbac/require'
import { getFitWeights } from '@/lib/fit/settings'
import { FitSubNav } from '../FitSubNav'
import { FitWeightsForm } from './FitWeightsForm'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'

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
      <div>
        <h1 className="text-xl font-semibold">Fit score weights</h1>
        <p className="text-sm text-muted-foreground">How much each factor counts when ranking a guard for a site. Changes apply to every Suggest-placements result.</p>
      </div>
      <FitSubNav />
      {weights ? <FitWeightsForm initial={weights} canEdit={edit.ok} /> : <LoadFailedAlert what="the saved weights" />}
      <div className="rounded-lg border bg-muted/30 p-3 text-xs text-muted-foreground">
        <span className="font-medium text-foreground">Experience factor</span>
        {' '}data is bulk-loaded from past employment records.{' '}
        {/* tap-ok: inline prose link mid-sentence — 44px would break the paragraph */}
        <Link
          href="/dashboard/admin/deployment/roster-builder/work-experience-import"
          className="font-medium text-primary underline underline-offset-2 hover:text-primary/80"
        >
          Import Work Experience &rarr;
        </Link>
      </div>
    </div>
  )
}
