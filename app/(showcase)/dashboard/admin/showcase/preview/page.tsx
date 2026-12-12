// app/(showcase)/dashboard/admin/showcase/preview/page.tsx
import type { Metadata } from 'next'
import { createClient } from '@/lib/supabase/server'
import { loadPublicShowcaseData } from '@/lib/showcase/public-feed'
import { getShowcaseAuditSnapshot } from '@/lib/showcase/audit-snapshot'
import { computeAuditDiff } from '@/lib/showcase/audit-diff'
import PublicPreviewPane, { type ConsentRow } from './PublicPreviewPane'

export const metadata: Metadata = { title: 'Public preview · Showcase' }
export const dynamic = 'force-dynamic'

export default async function ShowcasePreviewPage() {
  const supabase = await createClient()
  const [payload, snapshot, clientsRes] = await Promise.all([
    loadPublicShowcaseData(),
    getShowcaseAuditSnapshot(),
    (supabase as any).from('clients').select('id, name, logo_public, sectors').order('name'),
  ])

  if (clientsRes.error) {
    console.error('[showcase/preview] clients query failed', clientsRes.error)
  }
  const clients: ConsentRow[] = ((clientsRes.data ?? []) as Array<{ id: string; name: string; logo_public: boolean; sectors: string[] | null }>)
    .map((c) => ({ id: c.id, name: c.name, logoPublic: !!c.logo_public, sectors: c.sectors ?? [] }))

  const diff = computeAuditDiff(snapshot, {
    clientNames: payload.consentedClients.map((c) => c.name).sort(),
    cities: payload.cities.map((c) => c.city).filter(Boolean).sort(),
  })

  return (
    <div className="h-dvh w-full overflow-auto bg-[#0a0f1c]">
      <PublicPreviewPane payload={payload} clients={clients} diff={diff} />
    </div>
  )
}
