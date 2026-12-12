// lib/doc201/pdf/LicenceListPdf.tsx
//
// The Licences list as ONE letterhead table, grouped by detachment (detachment-name order, "No detachment" last): the print twin of the
// Licences tab, in the same row order inside a group. Marker and notes use the screen's copy (licence-export.ts). Pure data-in / Buffer-out
// (no Supabase, no clock: the caller passes the PHT generated-at text and today). The title comes from the caller's PARSED filters, never
// from the URL. Portrait LETTER, the same page width as every 201 sheet.

import { NO_COMMANDER_LABEL } from '@/lib/doc201/detachment-commanders'
import { Document, Page, Text, View, StyleSheet, renderToBuffer } from '@react-pdf/renderer'
import { ChasePageFooter, Letterhead, PDF_PAGE_PADDING_X } from './Detachment201Pdf'
import { fileDateLabel } from './format'
import { employeeStatusText } from '@/lib/employees'
import type { LicenceRow } from '@/lib/doc201/licence-list'
import {
  groupLicenceRows, licenceDaysText, licenceHardCopyLabel, licenceNotes, LICENCE_NO_DATE_LABEL, LICENCE_OFF_DUTY_MARKER,
} from '@/lib/doc201/licence-export'

export interface LicenceListPdfMeta {
  title: string
  /** Already formatted in PHT by the caller. */
  generatedAt: string
  today: string
  /** The filter line under the title (licence-export.ts licenceListScopeLine). */
  scopeLine?: string
}

const COLORS = { ink: '#0f172a', text: '#1e293b', faint: '#64748b', border: '#e2e8f0', head: '#f1f5f9', red: '#b91c1c', amber: '#b45309' }

// 18 + 128 + 52 + 82 + 66 + 52 + 154 = 552 = LETTER 612 less the sheet's 2 x 30pt padding.
const W = { num: 18, guard: 128, status: 52, sup: 82, expiry: 66, hard: 52, notes: 154 }

const s = StyleSheet.create({
  page: { paddingTop: 36, paddingBottom: 40, paddingHorizontal: PDF_PAGE_PADDING_X, fontSize: 8, fontFamily: 'Arimo', color: COLORS.text },
  titleWrap: { marginTop: 12, marginBottom: 4, alignItems: 'center' },
  title: { fontSize: 13, fontWeight: 'bold', color: COLORS.ink, textAlign: 'center' },
  scope: { fontSize: 9, color: COLORS.amber, textAlign: 'center', marginTop: 3 },
  meta: { fontSize: 8, color: COLORS.faint, textAlign: 'center', marginBottom: 10 },
  groupHead: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 10, paddingVertical: 3, paddingHorizontal: 3, backgroundColor: COLORS.head, borderBottomWidth: 1.5, borderBottomColor: COLORS.ink },
  groupName: { fontSize: 9, fontWeight: 'bold', color: COLORS.ink, maxLines: 1, textOverflow: 'ellipsis', flex: 1 },
  groupCount: { fontSize: 8, color: COLORS.faint },
  headRow: { flexDirection: 'row', paddingVertical: 2, paddingHorizontal: 3, borderBottomWidth: 0.5, borderBottomColor: COLORS.faint },
  headCell: { fontSize: 7, fontWeight: 'bold', color: COLORS.faint },
  row: { flexDirection: 'row', paddingVertical: 2.5, paddingHorizontal: 3, borderBottomWidth: 0.5, borderBottomColor: COLORS.border },
  num: { width: W.num, textAlign: 'right', paddingRight: 4, color: COLORS.faint },
  name: { fontWeight: 'bold', color: COLORS.ink },
  code: { fontSize: 7, color: COLORS.faint },
  expired: { color: COLORS.red, fontWeight: 'bold' },
  note: { fontSize: 7.5, color: COLORS.text },
  noteOffDuty: { fontSize: 7.5, fontWeight: 'bold', color: COLORS.red },
  noteFlag: { fontSize: 7.5, color: COLORS.amber },
  empty: { marginTop: 24, fontSize: 10, textAlign: 'center', color: COLORS.faint },
})

const HEADS: Array<[string, number]> = [['#', W.num], ['Guard name', W.guard], ['Status', W.status], ['Detachment Commander', W.sup], ['Licence expiry', W.expiry], ['Hard copy', W.hard], ['Notes', W.notes]]

function Row({ r, n, today }: { r: LicenceRow; n: number; today: string }) {
  const notes = licenceNotes(r, today)
  const expired = r.licenceExpiryDate != null && r.licenceExpiryDate < today
  return (
    <View style={s.row} wrap={false}>
      <Text style={s.num}>{n}</Text>
      <View style={{ width: W.guard, paddingRight: 4 }}>
        <Text style={s.name}>{r.fullName}</Text>
        {r.guardCode ? <Text style={s.code}>{r.guardCode}</Text> : null}
      </View>
      <Text style={{ width: W.status, paddingRight: 4 }}>{employeeStatusText(r.status)}</Text>
      <Text style={{ width: W.sup, paddingRight: 4 }}>{r.commanderName ?? NO_COMMANDER_LABEL}</Text>
      <View style={{ width: W.expiry, paddingRight: 4 }}>
        {r.licenceExpiryDate ? (
          <>
            <Text style={expired ? s.expired : undefined}>{fileDateLabel(r.licenceExpiryDate)}</Text>
            <Text style={s.code}>{licenceDaysText(r.licenceExpiryDate, today)}</Text>
          </>
        ) : <Text style={s.code}>{LICENCE_NO_DATE_LABEL}</Text>}
      </View>
      <Text style={{ width: W.hard, paddingRight: 4 }}>{licenceHardCopyLabel(r.hardCopyState)}</Text>
      <View style={{ width: W.notes }}>
        {r.renewalInReview && !notes.some((x) => x === LICENCE_OFF_DUTY_MARKER) ? <Text style={s.note}>Renewal in review</Text> : null}
        {notes.map((t) => (
          <Text key={t} style={t === LICENCE_OFF_DUTY_MARKER ? s.noteOffDuty : t.startsWith('Submission') ? s.noteFlag : s.note}>{t}</Text>
        ))}
        {!r.renewalInReview && notes.length === 0 ? <Text style={s.code}>—</Text> : null}
      </View>
    </View>
  )
}

export default function LicenceListPdf({ rows, meta }: { rows: readonly LicenceRow[]; meta: LicenceListPdfMeta }) {
  const groups = groupLicenceRows(rows)
  return (
    <Document title={`${meta.title}${meta.scopeLine ? ` — ${meta.scopeLine}` : ''}`}>
      <Page size="LETTER" style={s.page}>
        <Letterhead />
        <View style={s.titleWrap}>
          <Text style={s.title}>{meta.title}</Text>
          {meta.scopeLine ? <Text style={s.scope}>{meta.scopeLine}</Text> : null}
        </View>
        <Text style={s.meta}>{`Generated ${meta.generatedAt} · ${rows.length} guard${rows.length === 1 ? '' : 's'}`}</Text>
        {groups.length === 0 ? <Text style={s.empty}>No licences match this list.</Text> : null}
        {groups.map((g) => (
          <View key={g.detachmentId ?? 'none'}>
            {/* minPresenceAhead keeps a heading from being stranded at the foot of a page with no guard under it. */}
            <View style={s.groupHead} minPresenceAhead={60}>
              <Text style={s.groupName}>{g.detachmentName}</Text>
              <Text style={s.groupCount}>{`${g.rows.length} guard${g.rows.length === 1 ? '' : 's'}`}</Text>
            </View>
            <View style={s.headRow} fixed={false}>
              {HEADS.map(([label, w]) => <Text key={label} style={[s.headCell, { width: w }]}>{label}</Text>)}
            </View>
            {g.rows.map((r, i) => <Row key={r.employeeId} r={r} n={i + 1} today={meta.today} />)}
          </View>
        ))}
        <ChasePageFooter siteName={meta.title} />
      </Page>
    </Document>
  )
}

/** The route's renderer (and the supervisor portal's): the document as a PDF buffer. */
export async function renderLicenceListPdf(rows: readonly LicenceRow[], meta: LicenceListPdfMeta): Promise<Buffer> {
  return renderToBuffer(<LicenceListPdf rows={rows} meta={meta} />)
}
