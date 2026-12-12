import Link from 'next/link'
import { notFound } from 'next/navigation'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { loadInspectionSettings } from '@/lib/post-inspections/load-settings'
import { loadInspectionFormStatus } from '@/lib/post-inspections/load-form'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import SettingsClient from './SettingsClient'
import { detachmentNameForTitle } from '@/lib/page-titles'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'

export async function generateMetadata({ params }: { params: Promise<{ detachmentId: string }> }) {
  const { detachmentId } = await params
  const name = await detachmentNameForTitle(detachmentId)
  return { title: name ? `Post Inspections — ${name}` : 'Post Inspections' }
}


export const dynamic = 'force-dynamic'

export default async function PostInspectionSettingsPage({
  params,
}: {
  params: Promise<{ detachmentId: string }>
}) {
  const { detachmentId } = await params
  const [access, bundle, formStatus] = await Promise.all([
    getAdminAccess(),
    loadInspectionSettings(detachmentId),
    loadInspectionFormStatus(detachmentId),
  ])
  if (!bundle || !bundle.config) notFound()
  const canEdit = canEditSection(access, 'post-inspections')

  return (
    <div className="mx-auto w-full max-w-5xl space-y-6 p-4 sm:p-6">
      <BreadcrumbName value={detachmentId} label={bundle.detachment.name} />
      <div>
        <Link
          href="/dashboard/admin/reports/post-inspections?tab=detachments"
          className={cn('inline-flex items-center md:inline text-sm text-muted-foreground hover:underline', TAP_MD)}
        >
          ← Post Inspections
        </Link>
        <h1 className="text-xl font-semibold">{bundle.detachment.name}</h1>
        <p className="text-sm text-muted-foreground">
          Inspection settings — posts come from this detachment&apos;s DAR Post Pool.
        </p>
      </div>
      <div className="flex items-center justify-between gap-3 rounded-lg border bg-card p-4">
        <div className="min-w-0">
          <p className="font-medium">Inspection form</p>
          <p className="text-sm text-muted-foreground">
            {formStatus.state === 'none' &&
              'Not set up yet — supervisors can’t file until a form is published.'}
            {formStatus.state === 'draft_only' &&
              `Draft v${formStatus.draftVersionNo} in progress — not yet published.`}
            {formStatus.state === 'published' && `Published v${formStatus.publishedVersionNo}.`}
            {formStatus.state === 'published_with_draft' &&
              `Published v${formStatus.publishedVersionNo} · draft v${formStatus.draftVersionNo} in progress.`}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {formStatus.state === 'none' && (
            <Badge variant="outline" className="border-amber-400 text-amber-700">No form</Badge>
          )}
          <Button asChild size="sm" variant="outline" className={TAP_MD}>
            {/* tap-ok: Button asChild — Radix Slot merges the parent's inline-flex + TAP_MD onto this Link (verified in components/ui/button.tsx) */}
            <Link href={`/dashboard/admin/reports/post-inspections/${detachmentId}/form`}>
              {formStatus.state === 'none' ? 'Set up form' : 'Open form builder'}
            </Link>
          </Button>
        </div>
      </div>
      <SettingsClient bundle={bundle} canEdit={canEdit} />
    </div>
  )
}
