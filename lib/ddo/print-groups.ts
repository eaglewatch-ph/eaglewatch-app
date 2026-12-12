// Pure snapshot -> DdoPageData mapping shared by the admin combined-print route
// and the supervisor-scoped print route. Extracted from the admin print page so
// both render identical multi-DDO output via <CombinedDdoPrintView>.

import { chunkGuardsForDdo, ddoShiftLabel } from '@/lib/ddo/format'
import type { DdoPageData, DdoSnapshot } from '@/lib/ddo/types'

export type DdoPrintGroup = { pages: DdoPageData[]; voidLabel: string | null }

export type DdoPrintRec = {
  id: string
  ddo_no: string
  issued_date: string
  period_label: string
  shift_hours: number | null
  snapshot: DdoSnapshot | null
  voided_at: string | null
  detachments?: { name: string | null } | null
}

function fmtLongDate(iso: string): string {
  if (!iso) return ''
  // Date-only string -> noon UTC anchor so the calendar day is stable (lint:tz).
  return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', {
    month: 'long', day: '2-digit', year: 'numeric', timeZone: 'UTC',
  })
}

const EMPTY_SNAPSHOT: DdoSnapshot = {
  roster: [],
  signatories: {
    presidentName: '', presidentTitle: '', presidentSignatureUrl: '',
    opsManagerName: '', opsManagerTitle: '', opsManagerSignatureUrl: '',
    custodianName: '', custodianTitle: '', custodianSignatureUrl: '',
    adminOfficerName: '', adminOfficerTitle: '', adminOfficerSignatureUrl: '',
  },
  header: { agencyAddress: '', agencyLicenseNo: '', agencyEmail: '' },
}

/** Render-time visibility of the two additional signatories. Both default to
 *  shown; a caller reads `getDdoSignatoryVisibility` and passes the result. */
export type DdoSignatoryVisibility = { showCustodian?: boolean; showAdminOfficer?: boolean }

/** Map DDO records to print groups. Pass `order` (requested id list) to preserve
 *  order; pass `visibility` to hide the Firearms Custodian / Admin Officer
 *  signature blocks (render-time — applies to every page here). */
export function recsToDdoPrintGroups(
  recs: DdoPrintRec[],
  order?: string[],
  visibility?: DdoSignatoryVisibility,
): DdoPrintGroup[] {
  const showCustodian = visibility?.showCustodian !== false
  const showAdminOfficer = visibility?.showAdminOfficer !== false
  const byId = new Map<string, DdoPrintRec>(recs.map((r) => [r.id, r]))
  const ordered = order && order.length
    ? order.map((id) => byId.get(id)).filter((r): r is DdoPrintRec => !!r)
    : recs
  return ordered.map((rec) => {
    const snapshot = (rec.snapshot ?? EMPTY_SNAPSHOT) as DdoSnapshot
    const dateLong = fmtLongDate(rec.issued_date)
    const shiftLabel = ddoShiftLabel(Number(rec.shift_hours ?? 12) || 12)
    const place = rec.detachments?.name ?? '—'
    const chunks = chunkGuardsForDdo(snapshot.roster ?? [], 33)
    const pageChunks = chunks.length ? chunks : [[]]
    const pages: DdoPageData[] = pageChunks.map((rows) => ({
      agencyEmail: snapshot.header.agencyEmail,
      ddoNo: rec.ddo_no,
      dateLong,
      durationLabel: rec.period_label,
      place,
      shiftLabel,
      signatories: snapshot.signatories,
      rows: rows.map((r) => ({ name: r.name, designation: r.designation, firearm: r.firearm })),
      showCustodian,
      showAdminOfficer,
    }))
    return { pages, voidLabel: rec.voided_at ? 'VOIDED' : null }
  })
}
