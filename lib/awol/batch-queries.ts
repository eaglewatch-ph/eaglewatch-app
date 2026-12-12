// lib/awol/batch-queries.ts
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import type { DueCaseInput } from './batch-due'

export async function getCurrentBatch(weekOf: string) {
  const sb: any = createAdminClient()
  const { data, error, status } = await sb.from('awol_batches')
    .select('id, week_of, status, postage_count, postage_total, transmittal_pdf_path')
    .eq('week_of', weekOf)
    .in('status', ['draft', 'approved', 'printed'])
    .maybeSingle()
  // A failed read must not look like "no batch this week" (that hides an approved batch and its print pack, and the cron would nudge for a
  // batch that exists): the page shows it as a failure, the cron and the anomaly rule skip the run. An error-less status 0 never reached the server.
  if (error) throw new Error(error.message)
  if (status === 0) throw new Error('Request never reached the server')
  return data ?? null
}

export async function loadDueItems(weekOf: string): Promise<DueCaseInput[]> {
  const sb: any = createAdminClient()
  const { data: cases, error } = await sb
    .from('awol_cases')
    // The embed leads the select so this marker sits on the line directly above
    // it and is a REAL JS comment. Inside the template below, `//` is not a
    // comment — postgrest-js would ship the text as part of the column list.
    // pii-read: service-role — callers are the AWOL admin pages (requireAdminSection('deployment')), the batch actions (requireAdminSectionEdit) and the AWOL cron
    .select(`employees ( id, full_name, guard_code, contact_number,
        address_street, address_barangay, address_city, address_postal_code,
        detachments!detachment_id ( name )
      ),
      id, current_notice_sequence, last_duty_date, ao_control_no,
      confirmed_at,
      awol_notices ( sequence, date_sent )
    `)
    .is('closed_at', null)
    .not('confirmed_at', 'is', null)
  // A failed read must not look like "nothing is due": callers either show it as a failure or keep their own documented fallback.
  if (error) throw new Error(error.message)

  return (cases ?? []).map((c: any) => {
    const e = c.employees ?? {}
    const address = [e.address_street, e.address_barangay, e.address_city, e.address_postal_code]
      .filter(Boolean).join(', ')
    return {
      id: c.id,
      employeeId: e.id ?? '',
      employeeName: e.full_name ?? '',
      guardCode: e.guard_code ?? '',
      contactNumber: e.contact_number ?? null,
      detachmentName: e.detachments?.name ?? '',
      address,
      currentNoticeSequence: c.current_notice_sequence ?? 0,
      lastDutyDate: c.last_duty_date ?? null,
      aoControlNo: c.ao_control_no ?? null,
      notices: (c.awol_notices ?? []).map((n: any) => ({ sequence: n.sequence, dateSent: n.date_sent })),
    } satisfies DueCaseInput
  })
}
