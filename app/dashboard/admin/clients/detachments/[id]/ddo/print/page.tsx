import { createClient } from '@/lib/supabase/server'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { chunkGuardsForDdo, ddoShiftLabel } from '@/lib/ddo/format'
import { getDdoSignatoryVisibility } from '@/lib/ddo/settings'
import { resolveDdoPageSignatures } from '@/lib/signatures/resolve'
import BulkDdoPrintView from './BulkDdoPrintView'
import type { DdoPageData, DdoSnapshot } from '@/lib/ddo/types'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Duty Detail Order' }

function fmtLongDate(iso: string): string {
  // Date-only (anchored noon UTC) → "Month DD, YYYY"; tz-stable (not a timestamp).
  if (!iso) return ''
  return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', {
    month: 'long', day: '2-digit', year: 'numeric', timeZone: 'UTC',
  })
}

export default async function Page({
  params, searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{ id?: string; view?: string }>
}) {
  await requireAdminSection('clients')
  const { id: detachmentId } = await params
  const { id: ddoId } = await searchParams
  if (!ddoId) return <div className="p-6 text-sm text-gray-500">No DDO specified.</div>

  const supabase = await createClient()

  // Load by id AND detachment_id (IDOR guard).
  const { data: rec } = await (supabase as any)
    .from('detachment_ddos')
    .select('id, detachment_id, ddo_no, issued_date, period_label, shift_hours, snapshot, voided_at')
    .eq('id', ddoId)
    .eq('detachment_id', detachmentId)
    .maybeSingle()
  if (!rec) return <div className="p-6 text-sm text-gray-500">DDO not found.</div>

  const { data: det } = await (supabase as any)
    .from('detachments').select('name').eq('id', detachmentId).maybeSingle()

  const { showCustodian, showAdminOfficer } = await getDdoSignatoryVisibility(supabase)

  const snapshot = (rec.snapshot ?? { roster: [], signatories: {}, header: {} }) as DdoSnapshot
  const dateLong = fmtLongDate(rec.issued_date)
  const shiftLabel = ddoShiftLabel(Number(rec.shift_hours ?? 12) || 12)
  const place = det?.name ?? '—'

  // Paginate; an empty roster still renders one valid shell page.
  const chunks = chunkGuardsForDdo(snapshot.roster ?? [], 33)
  const pageChunks = chunks.length ? chunks : [[]]

  const pages: DdoPageData[] = pageChunks.map((rows) => ({
    agencyEmail: snapshot.header.agencyEmail,
    ddoNo: rec.ddo_no,
    dateLong,
    durationLabel: rec.period_label,
    place,
    shiftLabel,
    // The snapshot's frozen 4 signatories map straight through (same shape);
    // render-time toggles decide whether the additional two actually print.
    signatories: snapshot.signatories,
    rows: rows.map((r) => ({ name: r.name, designation: r.designation, firearm: r.firearm })),
    showCustodian,
    showAdminOfficer,
  }))

  // The signature images live in a private bucket the browser cannot read: resolve them here, for
  // the one DDO this page already loaded (id + detachment_id above), and hand the client data URLs.
  const signatureImages = await resolveDdoPageSignatures(pages)

  return <BulkDdoPrintView pages={pages} signatureImages={signatureImages} voidLabel={rec.voided_at ? 'VOIDED' : null} />
}
