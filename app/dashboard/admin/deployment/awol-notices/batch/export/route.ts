// app/dashboard/admin/deployment/awol-notices/batch/export/route.ts
//
// CSV export of a specific AWOL batch's notices.
// Based on the active/export/route.ts template, but batch-scoped: it also
// includes re-mail rider rows and a leading Kind column (original / re-mail).
// A draft batch lists everything attached; otherwise the file is the mailing list: only recorded letters and mailed re-mails.
// ?batchId=<uuid> required.

import { NextRequest } from 'next/server'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { fetchKeysetRows } from '@/lib/dashboard/fetch-keyset-rows'
import { todayPHT } from '@/lib/datetime/pht'

export const dynamic = 'force-dynamic'

const MAX_ROWS = 5000

type ExportRow = {
  kind: 'original' | 're-mail'
  guard_name: string
  guard_code: string
  contact_number: string
  detachment: string
  sequence: number | string
  date_sent: string
  registry_receipt_no: string
  delivery_status: string
  mailing_address: string
}

const COLUMNS: CsvColumn<ExportRow>[] = [
  { header: 'Kind',                accessor: (r) => r.kind },
  { header: 'Guard Name',          accessor: (r) => r.guard_name },
  { header: 'Guard Code',          accessor: (r) => r.guard_code },
  { header: 'Contact Number',      accessor: (r) => r.contact_number },
  { header: 'Detachment',          accessor: (r) => r.detachment },
  { header: 'Sequence',            accessor: (r) => r.sequence },
  { header: 'Date Sent',           accessor: (r) => r.date_sent },
  { header: 'Registry Receipt No', accessor: (r) => r.registry_receipt_no },
  { header: 'Delivery Status',     accessor: (r) => r.delivery_status },
  { header: 'Mailing Address',     accessor: (r) => r.mailing_address },
]

export async function GET(req: NextRequest) {
  const access = await getAdminAccess()
  // canViewSection also admits a profile with admin_classifications but no admin role; the service-role read below needs the admin tier.
  if (!access || !access.isAdmin || !canViewSection(access, 'deployment')) {
    return new Response('Forbidden', { status: 403 })
  }

  const batchId = req.nextUrl.searchParams.get('batchId')
  if (!batchId) return new Response('Missing batchId', { status: 400 })

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase = await createClient() as any

  // Nested embed: awol_notices → awol_cases → employees + detachments
  // This mirrors the proven pattern in lib/awol/transmittal-generate.ts
  // (generateAndStoreTransmittal) which does awol_cases(employees(...)) successfully.
  // The API answers at most 1,000 rows per request, so a plain .limit(MAX_ROWS) silently stopped at 1,000 per read. fetchKeysetRows pages each read by
  // keyset: notices by (sequence asc, id asc), riders by id (they had no order). `id` rides along in both selects for the cursor.
  let noticeRead, riderRead
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    type Any = Record<string, any>
    const { data: batch, error: batchError } = await supabase.from('awol_batches').select('status').eq('id', batchId).maybeSingle()
    if (batchError) throw new Error('could not read the batch')
    const recordedOnly = batch?.status !== 'draft'
    noticeRead = await fetchKeysetRows<Any>(
      () => {
        const q = supabase
          .from('awol_notices')
          .select(
            // contact_number is closed to every signed-in user by the employees
            // column grant, so it is read with the service-role client below. The
            // employee id is selected in its place — it is what keys that lookup.
            'id, sequence, date_sent, registry_receipt_no, delivery_status, address_snapshot, awol_cases!inner(employees(id, full_name, guard_code), detachments!detachment_id(name))',
          )
          .eq('awol_batch_id', batchId)
        return recordedOnly ? q.not('approved_at', 'is', null) : q
      },
      { sort: { column: 'sequence', ascending: true }, maxRows: MAX_ROWS },
    )
    // Riders (PR8 re-mail sidecar rows) attached to this batch — same embed
    // shape as the notice query, plus the rider's own address_snapshot /
    // remailed_at (the rider's live address at generation time, not the
    // notice's original snapshot).
    riderRead = await fetchKeysetRows<Any>(
      () => {
        const q = supabase
          .from('awol_notice_remails')
          .select(
            'id, address_snapshot, registry_receipt_no, remailed_at, awol_notices!inner(sequence, awol_cases!inner(employees(id, full_name, guard_code), detachments!detachment_id(name)))',
          )
          .eq('batch_id', batchId)
        return recordedOnly ? q.not('remailed_at', 'is', null) : q
      },
      { sort: null, maxRows: MAX_ROWS },
    )
  } catch (e) {
    return new Response(`Export failed: ${e instanceof Error ? e.message : 'read failed'}`, { status: 500 })
  }
  const { rows: notices, truncated: noticesTruncated } = noticeRead
  const { rows: riders, truncated: ridersTruncated } = riderRead

  // One lookup covering both the original notices and the re-mail riders.
  const piiByGuard = await loadEmployeePii(
    [
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ...(notices ?? []).map((n: any) => n.awol_cases?.employees?.id as string | null),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ...(riders ?? []).map((r: any) => r.awol_notices?.awol_cases?.employees?.id as string | null),
    ],
    ['contact_number'],
    "getAdminAccess() + canViewSection('deployment') at the top of this route",
  )

  const fmtDate = (d: string | null | undefined): string => (d ? String(d).slice(0, 10) : '')

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const noticeRows: ExportRow[] = (notices ?? []).map((n: any) => {
    const c = n.awol_cases ?? {}
    return {
      kind: 'original',
      guard_name: c.employees?.full_name ?? '',
      guard_code: c.employees?.guard_code ?? '',
      contact_number: piiByGuard.get(c.employees?.id)?.contact_number ?? '',
      detachment: c.detachments?.name ?? '',
      sequence: n.sequence ?? '',
      date_sent: fmtDate(n.date_sent),
      registry_receipt_no: n.registry_receipt_no ?? '',
      delivery_status: n.delivery_status ?? '',
      mailing_address: n.address_snapshot ?? '',
    }
  })

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const riderRows: ExportRow[] = (riders ?? []).map((r: any) => {
    const notice = r.awol_notices ?? {}
    const c = notice.awol_cases ?? {}
    return {
      kind: 're-mail',
      guard_name: c.employees?.full_name ?? '',
      guard_code: c.employees?.guard_code ?? '',
      contact_number: piiByGuard.get(c.employees?.id)?.contact_number ?? '',
      detachment: c.detachments?.name ?? '',
      sequence: notice.sequence ?? '',
      date_sent: fmtDate(r.remailed_at),
      registry_receipt_no: r.registry_receipt_no ?? '',
      delivery_status: '',
      mailing_address: r.address_snapshot ?? '',
    }
  })

  const rows: ExportRow[] = [...noticeRows, ...riderRows]

  const csv = toCsv(COLUMNS, rows)
  const cut = [noticesTruncated && 'notices', ridersTruncated && 're-mail riders'].filter(Boolean).join(' and ')
  const notice = cut ? `# Export limited to first ${MAX_ROWS} rows — only the first ${MAX_ROWS} ${cut} of this batch were read; the rest are not in this file.\r\n` : ''
  const today = todayPHT()
  return csvResponse(`awol-batch-${batchId}-${today}.csv`, notice + csv)
}
