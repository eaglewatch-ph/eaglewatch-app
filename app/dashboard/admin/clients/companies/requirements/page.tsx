import type { SupabaseClient } from '@supabase/supabase-js'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import ReadOnlyNotice from '@/components/master-lists/ReadOnlyNotice'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { PageHeading } from '@/components/ui/page-heading'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { loadRequirementEvidence } from '@/lib/client-requirements/evidence'
import { REQUIREMENT_UNITS } from '@/lib/client-requirements/fields'
import { loadClientRequirements } from '@/lib/client-requirements/load'
import { buildUnitFacts, sheetDiffers, type DetachmentRequirementRow } from '@/lib/client-requirements/suggest'
import { loadOptionListOrEmpty } from '@/lib/option-lists/load'
import RequirementsTable, { type RequirementRow } from './RequirementsTable'

export const metadata = { title: 'Client requirements' }
export const dynamic = 'force-dynamic'

/** One row per client. Only counts leave the server: no detachment rows. */
async function loadRows(sb: SupabaseClient): Promise<RequirementRow[]> {
  const [clients, requirements, evidence] = await Promise.all([
    fetchAllRows<{ id: string; name: string }>(() => sb.from('clients').select('id, name').order('name')),
    loadClientRequirements(sb),
    loadRequirementEvidence(sb),
  ])
  const byClient = new Map<string, DetachmentRequirementRow[]>()
  for (const d of evidence.dets) if (d.client_id) byClient.set(d.client_id, [...(byClient.get(d.client_id) ?? []), d])
  return clients
    .map(({ id, name }) => {
      const dets = byClient.get(id) ?? []
      const values = requirements.get(id)?.values ?? null
      const own = dets.filter((d) => REQUIREMENT_UNITS.some((u) => d[u.columns[0]] !== null)).length
      const differs = values ? sheetDiffers(buildUnitFacts(dets, evidence.sheet, evidence.uniformCanon), values) : []
      return { id, name, values, follow: dets.length - own, own, differs }
    })
    .sort((a, b) => Number(b.follow + b.own > 0) - Number(a.follow + a.own > 0))
}

// Gated by companies/layout.tsx (requireAdminSection('clients')); the actions re-check server-side.
export default async function ClientRequirementsPage({ searchParams }: { searchParams: Promise<{ client?: string }> }) {
  await requireAdmin()
  const access = await getAdminAccess()
  const canEdit = canEditSection(access, 'clients')
  const { client } = await searchParams
  const supabase = (await createClient()) as unknown as SupabaseClient
  const [rows, uniform] = await Promise.all([
    loadRows(supabase).catch((error: unknown) => {
      console.error('[requirements] could not load the list', { error })
      return null
    }),
    canEdit ? loadOptionListOrEmpty('uniform_type') : null,
  ])

  return (
    <div className="space-y-6 p-4 md:p-6">
      <PageHeading title="Client requirements" caption="A detachment with no value of its own follows its company." />
      {!canEdit && <ReadOnlyNotice>Read-only — your classification can view client requirements but not change them.</ReadOnlyNotice>}
      {rows
        ? <RequirementsTable rows={rows} canEdit={canEdit} initialClientId={client ?? null} uniform={uniform} />
        : <LoadFailedAlert what="the client requirements" />}
    </div>
  )
}
