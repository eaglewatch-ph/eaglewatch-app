// lib/ias/render-pdf.tsx
//
// React-PDF rendering of an IAS record. Layout mirrors the paper IAS form
// (and the modernized mockup at docs/ship-reports/2026-05-26-ias-form-modern-mockup.html).

import { Document, Page, Text, View, StyleSheet } from '@react-pdf/renderer'
import type { IasRecord } from './types'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

const s = StyleSheet.create({
  page: { padding: 28, fontFamily: 'Helvetica', fontSize: 10 },
  header: { flexDirection: 'row', justifyContent: 'space-between', borderBottomWidth: 2, paddingBottom: 8, marginBottom: 14 },
  brandText: { fontSize: 12, fontFamily: 'Helvetica-Bold' },
  title: { fontSize: 18, fontFamily: 'Helvetica-Bold', textAlign: 'center', marginVertical: 12, letterSpacing: 2 },
  section: { marginVertical: 10 },
  sectionLabel: { fontSize: 9, fontFamily: 'Helvetica-Bold', color: '#666', textTransform: 'uppercase', letterSpacing: 1, marginBottom: 4 },
  row: { flexDirection: 'row', justifyContent: 'space-between', marginVertical: 2 },
  label: { fontFamily: 'Helvetica-Bold' },
  recoBlock: { backgroundColor: '#f9fafb', padding: 10, marginVertical: 6, borderLeftWidth: 2 },
  sig: { marginTop: 14, flexDirection: 'row', justifyContent: 'space-between' },
  sigBlock: { flex: 1, marginHorizontal: 8 },
  sigLine: { borderBottomWidth: 1, height: 24, marginBottom: 2 },
  sigCaption: { fontSize: 8, textAlign: 'center', color: '#555' },
  footer: { position: 'absolute', bottom: 18, left: 28, right: 28, fontSize: 8, color: '#888', textAlign: 'center' },
})

export type IasPdfProps = {
  rec: IasRecord
  guardName: string
  detachmentName: string
}

export function IasPdf({ rec, guardName, detachmentName }: IasPdfProps) {
  return (
    <Document>
      <Page size="A4" style={s.page}>
        <View style={s.header}>
          <Text style={s.brandText}>Eaglewatch Security Services</Text>
          <Text style={{ fontSize: 9 }}>Blotter: {rec.blotter_case_no ?? ''}</Text>
        </View>
        {rec.voided_at && (
          <View style={{ marginTop: 4, marginBottom: 4, borderWidth: 1, borderColor: '#b91c1c', padding: 4 }}>
            <Text style={{ color: '#b91c1c', fontSize: 11, fontWeight: 'bold', textAlign: 'center' }}>
              VOIDED{rec.void_reason ? ` — ${rec.void_reason}` : ''}
            </Text>
          </View>
        )}
        <Text style={s.title}>INVESTIGATION ACTION SLIP</Text>

        <View style={s.section}>
          <Text style={s.sectionLabel}>Subject</Text>
          <View style={s.row}><Text style={s.label}>Guard:</Text><Text>{guardName}</Text></View>
          <View style={s.row}><Text style={s.label}>Detachment:</Text><Text>{detachmentName}</Text></View>
          <View style={s.row}>
            <Text style={s.label}>Length of stay (months):</Text>
            <Text>{rec.length_of_stay_months ?? ''}</Text>
          </View>
        </View>

        <View style={s.section}>
          <Text style={s.sectionLabel}>A. Incident Report</Text>
          <Text><Text style={s.label}>Who: </Text>{rec.incident_who ?? ''}</Text>
          <Text><Text style={s.label}>What: </Text>{rec.incident_what ?? ''}</Text>
          <Text><Text style={s.label}>Where: </Text>{rec.incident_where ?? ''}</Text>
          <Text><Text style={s.label}>When: </Text>{rec.incident_when ?? ''}</Text>
          <Text><Text style={s.label}>Why: </Text>{rec.incident_why ?? ''}</Text>
        </View>

        <View style={s.section}>
          <Text style={s.sectionLabel}>B. Supervisor's Recommendation</Text>
          <View style={s.recoBlock}>
            <Text>
              The subject guard committed <Text style={s.label}>{rec.offense ?? ''}</Text>,
              equivalent to <Text style={s.label}>{rec.demerits_offense ?? ''}</Text> demerits,
              with a total of <Text style={s.label}>{rec.demerits_total_6mo ?? ''}</Text> demerits
              for the past 6 months, carrying an equivalent penalty of <Text style={s.label}>{rec.penalty_days ?? ''}</Text> days
              suspension{rec.deferred_punishment_days ? `, plus ${rec.deferred_punishment_days} days deferred punishment` : ''}.
              After suspension, please <Text style={s.label}>{rec.post_suspension_action ?? ''}</Text> the subject to my unit.
            </Text>
          </View>
          <View style={s.sig}>
            <View style={s.sigBlock}>
              <View style={s.sigLine}><Text>{rec.commander_printed_name ?? ''}</Text></View>
              <Text style={s.sigCaption}>Detachment Commander</Text>
            </View>
            <View style={s.sigBlock}>
              <View style={s.sigLine}>
                <Text>{rec.commander_signed_at ? new Date(rec.commander_signed_at).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila' }) : ''}</Text>
              </View>
              <Text style={s.sigCaption}>Date</Text>
            </View>
          </View>
        </View>

        <View style={s.section}>
          <Text style={s.sectionLabel}>C. Action Taken</Text>
          <Text style={{ fontStyle: 'italic', color: '#888' }}>
            (To be filled by Discipline)
          </Text>
        </View>

        <Text style={s.footer}>
          PIN-04 · Generated {formatPhtDateTime(new Date(), 'numeric')} · Eaglewatch Security Services
        </Text>
      </Page>
    </Document>
  )
}
