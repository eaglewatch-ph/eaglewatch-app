import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdminExportAccess } from '@/lib/export-auth'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { todayPHT } from '@/lib/datetime/pht'
import { missingFieldsFor } from '@/lib/detachments/remediation'
import { loadDetachmentRemediation } from '@/lib/detachments/remediation-loader'

// The "Export CSV" on the Data remediation page. Same gate as the page
// (requireAdmin), and the same load — so the file lists exactly the sites and
// fields the page does.
export async function GET() {
  const denied = await requireAdminExportAccess('clients')
  if (denied) return denied

  const supabase = await createClient()
  const { activeRows, terminatedRows, clientNames } =
    await loadDetachmentRemediation(supabase as any, { includeTerminated: true, contactsDb: createAdminClient() })

  const rows = [...activeRows, ...terminatedRows]
    .map((r) => ({
      name: r.name,
      status: r.status,
      company: r.client_id ? (clientNames[r.client_id] ?? '') : '',
      missing: missingFieldsFor(r).map((f) => f.label).join('; '),
    }))
    .filter((r) => r.missing.length > 0)

  type Row = (typeof rows)[number]
  const columns: CsvColumn<Row>[] = [
    { header: 'Detachment',    accessor: (r) => r.name },
    { header: 'Status',        accessor: (r) => r.status },
    { header: 'Company',       accessor: (r) => r.company },
    { header: 'Missing fields', accessor: (r) => r.missing },
  ]

  return csvResponse(`detachment-remediation-${todayPHT()}.csv`, toCsv(columns, rows))
}
