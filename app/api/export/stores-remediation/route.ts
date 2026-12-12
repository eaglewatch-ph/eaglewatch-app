import { createClient } from '@/lib/supabase/server'
import { requireAdminExportAccess } from '@/lib/export-auth'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { todayPHT } from '@/lib/datetime/pht'
import {
  STORE_REMEDIATION_FIELDS,
  isActiveStore,
  storeMissingFieldsFor,
  type StoreRemediationRow,
} from '@/lib/stores/remediation'

type ExportRow = StoreRemediationRow & { company: string; missing: string }

// The stores "Export CSV" on the Data remediation page. Same gate as the page
// (requireAdmin); both reads paged, like the page's.
export async function GET() {
  const denied = await requireAdminExportAccess('clients')
  if (denied) return denied

  const supabase = await createClient()
  const [stores, clients] = await Promise.all([
    fetchAllRows<any>(() => (supabase as any)
      .from('stores')
      .select('id, name, client_id, status, client_email_recipients, remarks')
      .eq('status', 'active')
      .order('name')),
    fetchAllRows<{ id: string; name: string }>(() => (supabase as any).from('clients').select('id, name')),
  ])

  const clientNames: Record<string, string> = {}
  for (const c of clients) clientNames[c.id] = c.name

  const rows: ExportRow[] = stores
    .map((s: any): StoreRemediationRow => ({
      id: s.id,
      name: s.name,
      client_id: s.client_id ?? null,
      status: s.status,
      client_email_recipients: s.client_email_recipients ?? [],
      remarks: s.remarks ?? null,
    }))
    .filter((r) => isActiveStore(r.status) && storeMissingFieldsFor(r).length > 0)
    .map((r) => {
      const missing = STORE_REMEDIATION_FIELDS.filter((f) => f.isMissing(r)).map((f) => f.label)
      return {
        ...r,
        company: r.client_id ? (clientNames[r.client_id] ?? '') : '',
        missing: missing.join('; '),
      }
    })

  const columns: CsvColumn<ExportRow>[] = [
    { header: 'Store',                    accessor: (r) => r.name },
    { header: 'Company',                  accessor: (r) => r.company },
    { header: 'Missing fields',           accessor: (r) => r.missing },
    { header: 'Client email recipients',  accessor: (r) => (r.client_email_recipients ?? []).join(', ') },
    { header: 'Remarks',                  accessor: (r) => r.remarks ?? '' },
  ]

  return csvResponse(`stores-remediation-${todayPHT()}.csv`, toCsv(columns, rows))
}
