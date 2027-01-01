import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdmin } from '@/lib/auth'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { REMEDIATION_FIELDS, type RemediationFieldKey } from '@/lib/detachments/remediation'
import { loadDetachmentRemediation } from '@/lib/detachments/remediation-loader'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { type StoreRemediationRow } from '@/lib/stores/remediation'
import RemediationClient from './RemediationClient'

export const metadata = { title: 'Detachments — Data Completeness' }


export const dynamic = 'force-dynamic'

const TAB_KEYS = REMEDIATION_FIELDS.map((f) => f.key) as string[]
const STORE_COLS = 'id, name, client_id, status, client_email_recipients, remarks'

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string; surface?: string }>
}) {
  await requireAdmin()
  await requireAdminSection('clients')
  const { tab, surface } = await searchParams
  const initialTab: RemediationFieldKey | undefined =
    tab && TAB_KEYS.includes(tab) ? (tab as RemediationFieldKey) : undefined
  const initialSurface: 'detachments' | 'stores' =
    surface === 'stores' ? 'stores' : 'detachments'
  const supabase = await createClient()

  // The detachment half is the same load the Export CSV and the weekly digest
  // use (lib/detachments/remediation-loader.ts), so the three cannot disagree
  // about which site is missing what. Every read is paged.
  const [{ activeRows, terminatedRows, clientNames }, stores] = await Promise.all([
    loadDetachmentRemediation(supabase as any, { includeTerminated: true, contactsDb: createAdminClient() }),
    fetchAllRows<any>(() => (supabase as any).from('stores').select(STORE_COLS)),
  ])

  const storeRows: StoreRemediationRow[] = stores.map((s: any) => ({
    id: s.id,
    name: s.name,
    client_id: s.client_id ?? null,
    status: s.status,
    client_email_recipients: s.client_email_recipients ?? [],
    remarks: s.remarks ?? null,
  }))

  return (
    <main className={cn(WIDE_PAGE, 'py-6')}>
      <h1 className="text-2xl font-semibold mb-1">Data remediation</h1>
      <p className="text-sm text-zinc-600 mb-6">
        Active sites missing key fields — fill them in inline to keep client contact data complete.
      </p>
      <RemediationClient
        activeRows={activeRows}
        terminatedRows={terminatedRows}
        clientNames={clientNames}
        initialTab={initialTab}
        initialSurface={initialSurface}
        storeRows={storeRows}
      />
    </main>
  )
}
