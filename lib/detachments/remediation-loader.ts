// lib/detachments/remediation-loader.ts
//
// THE one read behind every detachment data-completeness surface: the
// Data remediation page, its "Export CSV" (/api/export/detachment-remediation)
// and the weekly admin digest (/api/cron/data-completeness-digest).
//
// Why it exists. Each of those three used to run its own copy of the reads,
// and the copies drifted:
//   * The export and the digest selected a column list that "mirrored" the
//     page's but stopped short of `dtr_filing_start_date/_source`, so their
//     rows read the "Attendance filing start" field as missing for EVERY active
//     site — a site confirmed on the page stayed listed in the CSV, and the
//     digest's per-site missing count was one too high.
//   * The digest never read `clients`, so it ignored client-level CI
//     recipients that the page honours: a site inheriting its client's list
//     counted as a gap in the email but not on the page.
//   * None of the reads was paged. PostgREST stops at 1,000 rows without an
//     error, and `idof_entries` (575 on 2026-10-06) is the closest to that
//     ceiling: past it, sites whose IDOF row fell off the page would show as
//     "missing IDOF" everywhere at once. Every read here goes through
//     fetchAllRows.
//
// Failure policy: the detachment, IDOF and client reads THROW — a silently
// empty IDOF or client list turns into false gaps (and, in the digest, a
// fingerprint cursor overwritten with the wrong set). The incident read only
// feeds display meta (counts, last-emailed), never a field's isMissing, so it
// degrades to "no incidents" instead.
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import {
  aggregateIncidentMeta,
  buildRemediationRow,
  type RemediationRow,
} from './remediation'

/** Every column buildRemediationRow reads for an ACTIVE site. */
export const REMEDIATION_ACTIVE_COLS =
  'id, name, status, client_id, client_email_recipients, contact_number, email, primary_contact, start_date, end_date, address_1, latitude, longitude, dtr_filing_start_date, dtr_filing_start_source'

// Terminated sites are only checked for `end_date` (the one 'terminated'-scope field).
const TERMINATED_COLS = 'id, name, status, client_id, end_date'

export type DetachmentRemediationData = {
  activeRows: RemediationRow[]
  /** Empty unless `includeTerminated` was set. */
  terminatedRows: RemediationRow[]
  clientNames: Record<string, string>
}

export async function loadDetachmentRemediation(
  supabase: SupabaseClient,
  // `contactsDb` reads the site and company contact fields, which only the server reads: a screen passes the service-role
  // client after its own gate. The cron's `supabase` is already that client.
  opts: { includeTerminated?: boolean; contactsDb?: SupabaseClient } = {},
): Promise<DetachmentRemediationData> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const contacts = (opts.contactsDb ?? supabase) as any
  const [active, terminated, clients, idof, incidents] = await Promise.all([
    // pii-read: service-role — requireAdmin() (page), requireAdminExportAccess (CSV) or the cron's own client
    fetchAllRows<any>(() => contacts.from('detachments').select(REMEDIATION_ACTIVE_COLS)
      .in('status', ['operational', 'single_post']).order('name')),
    opts.includeTerminated
      ? fetchAllRows<any>(() => sb.from('detachments').select(TERMINATED_COLS)
        .eq('status', 'terminated').order('name'))
      : Promise.resolve([]),
    fetchAllRows<{ id: string; name: string; client_email_recipients: string[] | null }>(
      // pii-read: service-role — requireAdmin() (page), requireAdminExportAccess (CSV) or the cron's own client
      () => contacts.from('clients').select('id, name, client_email_recipients'),
    ),
    fetchAllRows<{ detachment_id: string | null }>(() => sb.from('idof_entries').select('detachment_id')),
    fetchAllRows<any>(() => sb.from('sa_critical_incidents')
      .select('detachment_id, incident_date, last_emailed_at, last_email_error')
      .is('deleted_at', null))
      .catch(() => []),
  ])

  const clientNames: Record<string, string> = {}
  const clientDefaultRecipients: Record<string, string[]> = {}
  for (const c of clients) {
    clientNames[c.id] = c.name
    if ((c.client_email_recipients ?? []).length > 0) clientDefaultRecipients[c.id] = c.client_email_recipients!
  }

  const idofSet = new Set<string>(idof.map((r) => r.detachment_id).filter(Boolean) as string[])
  const incidentMeta = aggregateIncidentMeta(incidents)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const toRow = (d: any) => buildRemediationRow({
    ...d,
    client_default_recipients: d.client_id ? (clientDefaultRecipients[d.client_id] ?? null) : null,
  }, idofSet, incidentMeta)

  return {
    activeRows: active.map(toRow),
    terminatedRows: terminated.map(toRow),
    clientNames,
  }
}
