import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { recsToDdoPrintGroups, type DdoPrintRec } from '@/lib/ddo/print-groups'
import { getDdoSignatoryVisibility } from '@/lib/ddo/settings'
import { resolveDdoPageSignatures } from '@/lib/signatures/resolve'
import CombinedDdoPrintView from '@/app/dashboard/admin/materials/duty-detail-order/print/CombinedDdoPrintView'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Duty Detail Order' }

export default async function Page({ searchParams }: { searchParams: Promise<{ id?: string; ids?: string; view?: string }> }) {
  const access = await requireSupervisorOrAdminPage()
  const sp = await searchParams
  const idList = [...(sp.id ? [sp.id] : []), ...((sp.ids ?? '').split(',').map((s) => s.trim()))]
    .map((s) => s.trim()).filter(Boolean)
  if (idList.length === 0) return <div className="p-6 text-sm text-gray-500">No DDO specified.</div>

  const supabase = await createClient()
  const { data: recs } = await (supabase as any)
    .from('detachment_ddos')
    .select('id, detachment_id, ddo_no, issued_date, period_label, shift_hours, snapshot, voided_at, detachments(name)')
    .in('id', idList)

  // IDOR guard: only DDOs for detachments the caller can access (admins see all).
  const allowed = new Set(access.detachmentIds)
  const scoped = ((recs ?? []) as any[]).filter((r) => access.isAdmin || allowed.has(r.detachment_id))
  if (scoped.length === 0) return <div className="p-6 text-sm text-gray-500">No DDO found.</div>

  const visibility = await getDdoSignatoryVisibility(supabase)
  const groups = recsToDdoPrintGroups(scoped as DdoPrintRec[], idList, visibility)
  // Resolve signatures only for the DDOs that passed the access filter above.
  const signatureImages = await resolveDdoPageSignatures(groups.flatMap((g) => g.pages))
  return <CombinedDdoPrintView groups={groups} signatureImages={signatureImages} />
}
