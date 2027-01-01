// lib/detachments/data-gap.ts
// Plain-array data-gap reader for the map (mirrors drift.ts:driftingIdsForRows).
// Returns ids of ACTIVE detachments missing ≥1 tracked field. Caller rebuilds a Set.
import { isActiveStatus, missingFieldsFor, type RemediationRow } from './remediation'

/**
 * True when a site has NO own CI recipients but inherits a non-empty client-level
 * default (client_id ∈ clientsWithRecipients). Such a site is NOT a recipients gap.
 */
export function siteInheritsClientRecipients(
  row: { client_id: string | null; client_email_recipients: string[] | null | undefined },
  clientsWithRecipients: Set<string>,
): boolean {
  if ((row.client_email_recipients ?? []).length > 0) return false
  return !!row.client_id && clientsWithRecipients.has(row.client_id)
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function dataGapIdsForRows(
  supabase: any,
  rows: { id: string; status: string }[],
): Promise<string[]> {
  const active = rows.filter((r) => isActiveStatus(r.status))
  if (active.length === 0) return []
  const ids = active.map((r) => r.id)

  // ONE query on clients (few rows, never URL-bloating) to resolve client-level
  // CI recipients — sites that inherit a non-empty client default are NOT a gap.
  // pii-read: service-role — requireAdmin() + canViewSection(access,'clients') in map-actions.ts:getDetachmentMapPins
  const { data: clientData, error: clientError } = await supabase
    .from('clients')
    .select('id, client_email_recipients')
  // A failed read must not look like "no recipients": that would mark every inheriting site as a gap.
  if (clientError) throw new Error(`Could not read the client email recipients: ${clientError.message}`)
  const clientRecipMap = new Map<string, string[]>()
  for (const c of (clientData ?? []) as { id: string; client_email_recipients: string[] | null }[]) {
    if ((c.client_email_recipients ?? []).length > 0) {
      clientRecipMap.set(c.id, c.client_email_recipients!)
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const colRows: any[] = []
  const idofSet = new Set<string>()
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50)
    const [{ data: cols, error: colsError }, { data: idof }] = await Promise.all([
      // pii-read: service-role — requireAdmin() + canViewSection(access,'clients') in map-actions.ts:getDetachmentMapPins
      supabase.from('detachments')
        .select('id, status, client_id, client_email_recipients, contact_number, email, primary_contact, start_date, end_date, address_1, latitude, longitude')
        .in('id', chunk),
      supabase.from('idof_entries').select('detachment_id').in('detachment_id', chunk),
    ])
    // A failed read must not look like "no gaps".
    if (colsError) throw new Error(`Could not read the detachment contact fields: ${colsError.message}`)
    for (const c of (cols ?? [])) colRows.push(c)
    for (const e of (idof ?? []) as { detachment_id: string | null }[]) {
      if (e.detachment_id) idofSet.add(e.detachment_id)
    }
  }

  const gap: string[] = []
  for (const d of colRows) {
    const row: RemediationRow = {
      id: d.id, name: '', status: d.status, client_id: d.client_id ?? null,
      client_email_recipients: d.client_email_recipients ?? [],
      contact_number: d.contact_number ?? null, email: d.email ?? null,
      primary_contact: d.primary_contact ?? null, start_date: d.start_date ?? null,
      end_date: d.end_date ?? null, address_1: d.address_1 ?? null,
      latitude: d.latitude ?? null, longitude: d.longitude ?? null,
      hasIdof: idofSet.has(d.id), incidentCount: 0,
      // Supply client-level recipients so missingFieldsFor honours inheritance.
      client_default_recipients: clientRecipMap.get(d.client_id ?? '') ?? null,
    }
    if (missingFieldsFor(row).length > 0) gap.push(d.id)
  }
  return gap
}
