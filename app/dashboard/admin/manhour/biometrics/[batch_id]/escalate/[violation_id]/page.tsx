// app/dashboard/admin/manhour/biometrics/[batch_id]/escalate/[violation_id]/page.tsx
import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { createIASFromBioViolation } from '../../escalate-action'

export const metadata = { title: 'Escalate to IAS' }


export const dynamic = 'force-dynamic'

export default async function EscalatePage({ params }: { params: Promise<{ batch_id: string; violation_id: string }> }) {
  await requireAdmin()
  const { batch_id, violation_id } = await params
  // This route is a write-on-render surface: it files the IAS record as a side
  // effect of loading. The Escalate link that reaches it is already hidden for
  // a read-only classification, so this bounces a hand-typed URL back to the
  // queue instead of firing createIASFromBioViolation only to render its
  // denial. The action re-checks requireSectionEdit — this gate is UX only.
  if (!canEditSection(await getAdminAccess(), 'manhour')) {
    redirect(`/dashboard/admin/manhour/biometrics/${batch_id}`)
  }
  const res = await createIASFromBioViolation(violation_id)
  if (!res.ok) {
    return (
      <div className="p-6 max-w-xl mx-auto">
        <h1 className="text-xl font-bold mb-2 text-rose-700">Escalation failed</h1>
        <p>{res.error}</p>
      </div>
    )
  }
  redirect(`/dashboard/admin/discipline-cases#${res.iasId}`)
}
