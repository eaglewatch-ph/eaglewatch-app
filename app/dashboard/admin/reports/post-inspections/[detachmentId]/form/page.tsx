import Link from 'next/link'
import { notFound } from 'next/navigation'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { loadCopySources, loadInspectionFormBundle } from '@/lib/post-inspections/load-form'
import FormBuilderClient from './FormBuilderClient'
import FormSetup from './FormSetup'
import { detachmentNameForTitle } from '@/lib/page-titles'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'

export async function generateMetadata({ params }: { params: Promise<{ detachmentId: string }> }) {
  const { detachmentId } = await params
  const name = await detachmentNameForTitle(detachmentId)
  return { title: name ? `Post Inspection — ${name}` : 'Post Inspection Form' }
}


export const dynamic = 'force-dynamic'

export default async function InspectionFormBuilderPage({
  params,
}: {
  params: Promise<{ detachmentId: string }>
}) {
  const { detachmentId } = await params
  const [access, bundle, copySources] = await Promise.all([
    getAdminAccess(),
    loadInspectionFormBundle(detachmentId),
    loadCopySources(detachmentId),
  ])
  if (!bundle) notFound()
  const canEdit = canEditSection(access, 'post-inspections')
  const needsSetup = !bundle.template || (!bundle.draft && !bundle.published)

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6 p-4 sm:p-6">
      <BreadcrumbName value={detachmentId} label={bundle.detachment.name} />
      <div>
        <Link
          href={`/dashboard/admin/reports/post-inspections/${detachmentId}`}
          className={cn('inline-flex items-center md:inline text-sm text-muted-foreground hover:underline', TAP_MD)}
        >
          ← {bundle.detachment.name} settings
        </Link>
        <h1 className="text-xl font-semibold">Inspection form</h1>
        <p className="text-sm text-muted-foreground">
          Supervisors answer these questions at every post check. Published versions are
          immutable — submissions always pin the version they were filed on.
        </p>
      </div>
      {needsSetup ? (
        <FormSetup detachmentId={detachmentId} copySources={copySources} canEdit={canEdit} />
      ) : (
        <FormBuilderClient
          key={bundle.draft?.version.updated_at ?? bundle.published?.version.id ?? 'none'}
          bundle={bundle}
          canEdit={canEdit}
          copySources={copySources}
        />
      )}
    </div>
  )
}
