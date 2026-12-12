import { createClient } from '@/lib/supabase/server'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { recsToDdoPrintGroups, type DdoPrintRec } from '@/lib/ddo/print-groups'
import { getDdoSignatoryVisibility } from '@/lib/ddo/settings'
import { resolveDdoPageSignatures } from '@/lib/signatures/resolve'
import CombinedDdoPrintView from './CombinedDdoPrintView'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Duty Detail Orders' }

export default async function Page({ searchParams }: { searchParams: Promise<{ ids?: string; view?: string }> }) {
  await requireAdminSection('materials')
  const { ids } = await searchParams
  const idList = (ids ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  if (idList.length === 0) return <div className="p-6 text-sm text-gray-500">No DDOs specified.</div>

  const supabase = await createClient()
  const { data: recs } = await (supabase as any)
    .from('detachment_ddos')
    .select('id, detachment_id, ddo_no, issued_date, period_label, shift_hours, snapshot, voided_at, detachments(name)')
    .in('id', idList)

  if (!recs || recs.length === 0) return <div className="p-6 text-sm text-gray-500">No DDOs found.</div>

  const visibility = await getDdoSignatoryVisibility(supabase)
  const groups = recsToDdoPrintGroups(recs as DdoPrintRec[], idList, visibility)
  // The signature images live in a private bucket the browser cannot read: resolve them here, once
  // for the whole bundle, and hand the client data URLs.
  const signatureImages = await resolveDdoPageSignatures(groups.flatMap((g) => g.pages))
  return <CombinedDdoPrintView groups={groups} signatureImages={signatureImages} />
}
