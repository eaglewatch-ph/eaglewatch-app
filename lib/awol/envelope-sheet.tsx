// lib/awol/envelope-sheet.tsx
// Envelope/mailing-label sheet Document — shared by the standalone
// /api/awol/envelope-sheet route and the combined print pack (PR10).
// Rows come from buildPackManifest, so card order + addresses always match
// the transmittal rows and the letters inside the envelopes.
import 'server-only'
import { Document, Page, View, Text, StyleSheet, Font } from '@react-pdf/renderer'
import path from 'path'
import type { PackRow } from '@/lib/awol/print-pack'

const FONT_DIR = path.join(process.cwd(), 'public', 'fonts')
Font.register({
  family: 'Arimo',
  fonts: [
    { src: path.join(FONT_DIR, 'Arimo-Regular.ttf'), fontWeight: 'normal' },
    { src: path.join(FONT_DIR, 'Arimo-Bold.ttf'),    fontWeight: 'bold' },
  ],
})

const s = StyleSheet.create({
  page:    { padding: 36, fontFamily: 'Arimo', fontSize: 11 },
  title:   { fontSize: 13, fontWeight: 'bold', marginBottom: 20, textAlign: 'center' },
  card:    { borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 4, padding: 12, marginBottom: 12 },
  name:    { fontWeight: 'bold', fontSize: 12, marginBottom: 4 },
  address: { fontSize: 10, color: '#475569', lineHeight: 1.5 },
  seq:     { fontSize: 9, color: '#94a3b8', marginTop: 4 },
})

export function EnvelopeSheetPdf({ rows }: { rows: PackRow[] }) {
  return (
    <Document>
      <Page size="A4" style={s.page}>
        <Text style={s.title}>AWOL Notice — Envelope Address Sheet</Text>
        {rows.map((r, i) => (
          <View key={i} style={s.card} wrap={false}>
            <Text style={s.name}>{r.name}</Text>
            <Text style={s.address}>{r.address}</Text>
            <Text style={s.seq}>Notice #{r.sequence}{r.kind === 'remail' ? ' (re-mail)' : ''}</Text>
          </View>
        ))}
      </Page>
    </Document>
  )
}
