import Link from 'next/link'
import { FORM_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'
import { requireAdminSection, requireSectionEdit } from '@/lib/admin-rbac/require'
import { getFitWeights } from '@/lib/fit/settings'
import { FitSubNav } from '../FitSubNav'
import { FitWeightsForm } from './FitWeightsForm'

export const metadata = { title: 'Guard Fit — Settings' }


export default async function FitSettingsPage() {
  await requireAdminSection('human-resources')
  const edit = await requireSectionEdit('human-resources')
  const weights = await getFitWeights()
  return (
    <div className={cn(FORM_PAGE, 'py-6 space-y-4')}>
      <div>
        <h1 className="text-xl font-semibold">Fit score weights</h1>
        <p className="text-sm text-muted-foreground">How much each factor counts when ranking a guard for a site. Changes apply to every Suggest-placements result.</p>
      </div>
      <FitSubNav />
      <FitWeightsForm initial={weights} canEdit={edit.ok} />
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
