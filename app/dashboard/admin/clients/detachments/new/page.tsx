import { createClient } from '@/lib/supabase/server'
import { requireAdmin, getAuthUser } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import DetachmentForm from '../DetachmentForm'
import { createDetachment } from '../actions'
import InquiryConversionBanner from './InquiryConversionBanner'
import { inquiryToDetachmentDefaults } from '@/lib/website-leads/prefill'
import { matchClientByName } from '@/lib/website-leads/client-match'
import { loadSinglePostDominantClientIds } from '@/lib/detachments/single-post-clients'
import { loadOptionListOrEmpty } from '@/lib/option-lists/load'
import type { Detachment } from '@/types/master-lists'

export const metadata = { title: 'New Detachment' }


export const dynamic = 'force-dynamic'

export default async function NewDetachmentPage({
  searchParams,
}: {
  searchParams: Promise<{ from_inquiry?: string; client_id?: string; client_error?: string }>
}) {
  await requireAdmin()
  const supabase = await createClient()
  const { from_inquiry: fromInquiry, client_id: clientIdParam, client_error: clientError } = await searchParams
  // No supervisor read here: a detachment being created has no assignments yet,
  // and the Supervisors tab loads its own picker options when it is opened.
  const [{ data: clients }, { data: batches }, user, dominantClientIds, cityList, uniformTypeList, access] = await Promise.all([
    (supabase as any).from('clients').select('id, name, client_number').order('name'),
    supabase.from('payroll_batches').select('id, batch_number').eq('active', true).order('batch_number'),
    getAuthUser(),
    loadSinglePostDominantClientIds(supabase),
    loadOptionListOrEmpty('city'),
    loadOptionListOrEmpty('uniform_type'),
    getAdminAccess(),
  ])

  let inquiryDefaults: Partial<Detachment> | undefined
  let bannerProps: { inquiryId: string; company: string; matchedClientName: string | null; hasClient: boolean; clientError: boolean } | null = null
  let idofSeedNumGuards: number | null = null
  // Without an inquiry, ?client_id= presets the client (Manpower's "Add branch"). An id that is not in the list is ignored.
  const presetDefaults: Partial<Detachment> | undefined =
    !fromInquiry && ((clients ?? []) as { id: string }[]).some((c) => c.id === clientIdParam)
      ? { client_id: clientIdParam }
      : undefined
  if (fromInquiry) {
    const { data: inq } = await (supabase as any)
      .from('website_inquiries')
      .select('id, company, contact_person, phone, email, site_details, num_guards')
      .eq('id', fromInquiry)
      .maybeSingle()
    if (inq) {
      const matched = matchClientByName((clients ?? []) as { id: string; name: string }[], inq.company)
      const clientId = clientIdParam || matched?.id || null
      inquiryDefaults = inquiryToDetachmentDefaults(inq, clientId) as Partial<Detachment>
      idofSeedNumGuards = inq.num_guards ?? null
      bannerProps = {
        inquiryId: inq.id,
        company: inq.company ?? '',
        matchedClientName: matched?.name ?? null,
        hasClient: !!clientId,
        clientError: clientError === '1',
      }
    }
  }

  return (
    <div className="p-6 max-w-4xl">
      <h1 className="text-xl font-bold text-gray-900 mb-6">Add Detachment</h1>
      {bannerProps && <InquiryConversionBanner {...bannerProps} />}
      <DetachmentForm
        action={createDetachment}
        clients={clients ?? []}
        canAddClient={canEditSection(access, 'clients')}
        batches={batches ?? []}
        cityOptions={cityList.options}
        cityPerms={cityList.perms}
        cityDegraded={cityList.degraded}
        uniformTypeOptions={uniformTypeList.options}
        uniformTypePerms={uniformTypeList.perms}
        uniformTypeDegraded={uniformTypeList.degraded}
        userId={user!.id}
        defaultValues={inquiryDefaults ?? presetDefaults}
        fromInquiryId={fromInquiry}
        idofSeedNumGuards={idofSeedNumGuards}
        clientDefaultRecipients={[]}
        clientName=""
        singlePostDominantClientIds={dominantClientIds}
        mcdoStoreType={{ classification: null, linkedStoreCode: null, canClassify: canEditSection(access, 'reports-sa') }}
      />
    </div>
  )
}
