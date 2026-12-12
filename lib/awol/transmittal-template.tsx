// lib/awol/transmittal-template.tsx
// Post Office Transmittal Certificate — generated as part of the weekly print pack.
// One per batch; stored at awol_batches.transmittal_pdf_path.
// Format per spec §17.

import { Document, Page, Text, View, Image, StyleSheet, Font } from '@react-pdf/renderer'
import path from 'path'
import { numberToWords } from './number-to-words'

const FONT_DIR = path.join(process.cwd(), 'public', 'fonts')
Font.register({
  family: 'Arimo',
  fonts: [
    { src: path.join(FONT_DIR, 'Arimo-Regular.ttf'), fontWeight: 'normal' },
    { src: path.join(FONT_DIR, 'Arimo-Bold.ttf'),    fontWeight: 'bold' },
  ],
})
const BANNER = path.join(process.cwd(), 'public', 'eaglewatch-banner.png')

export type TransmittalRow = {
  no: number
  registryReceipt: string    // actual receipt if encoded; placeholder 'Notice #N' if not yet
  name: string
  address: string
}

export type TransmittalData = {
  date: string               // PHT Monday 'YYYY-MM-DD'
  companyTin: string
  postOfficeAddressee: string
  rows: TransmittalRow[]
  signatories: {
    preparedByName: string
    preparedByTitle: string
    notedByName: string
    notedByTitle: string
  }
}

const s = StyleSheet.create({
  page:      { paddingTop: 28, paddingBottom: 36, paddingHorizontal: 48, fontFamily: 'Arimo', fontSize: 10, color: '#1e293b' },
  banner:    { width: 480, height: 52, alignSelf: 'center', marginBottom: 4 },
  divider:   { borderBottomWidth: 1, borderBottomColor: '#0f172a', marginBottom: 12 },
  title:     { fontSize: 13, fontWeight: 'bold', textAlign: 'center', marginBottom: 12, letterSpacing: 0.5 },
  meta:      { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 8, fontSize: 9, color: '#475569' },
  addressee: { marginBottom: 6 },
  salute:    { marginBottom: 12 },
  body:      { marginBottom: 16, lineHeight: 1.6, textAlign: 'justify' },
  bold:      { fontWeight: 'bold' },
  // Table
  tableHead: { flexDirection: 'row', backgroundColor: '#f1f5f9', borderBottomWidth: 1, borderBottomColor: '#0f172a', paddingVertical: 4, paddingHorizontal: 4 },
  row:       { flexDirection: 'row', paddingVertical: 3, paddingHorizontal: 4, borderBottomWidth: 0.5, borderBottomColor: '#e2e8f0' },
  rowAlt:    { flexDirection: 'row', paddingVertical: 3, paddingHorizontal: 4, backgroundColor: '#f8fafc', borderBottomWidth: 0.5, borderBottomColor: '#e2e8f0' },
  cNo:       { width: 28, fontSize: 9 },
  cReg:      { width: 100, fontSize: 9 },
  cName:     { flex: 1, fontSize: 9 },
  cAddr:     { flex: 2, fontSize: 9 },
  thCell:    { fontWeight: 'bold', fontSize: 9, textTransform: 'uppercase', letterSpacing: 0.4 },
  // Signatories
  sigRow:    { flexDirection: 'row', marginTop: 32 },
  sigBlock:  { flex: 1 },
  sigLabel:  { fontSize: 9, color: '#475569', marginBottom: 6 },
  sigName:   { fontWeight: 'bold', borderBottomWidth: 1, borderBottomColor: '#1e293b', paddingBottom: 2, width: 160 },
  sigTitle:  { fontSize: 9, color: '#475569', marginTop: 2 },
})

function fmtDate(iso: string) {
  const d = new Date(iso + 'T12:00:00Z')
  return d.toLocaleDateString('en-PH', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' })
}

export function TransmittalPdf({ data }: { data: TransmittalData }) {
  const { date, companyTin, postOfficeAddressee, rows, signatories } = data
  const count = rows.length

  return (
    <Document>
      <Page size="A4" style={s.page}>
        <Image src={BANNER} style={s.banner} />
        <View style={s.divider} />

        <Text style={s.title}>POST OFFICE TRANSMITTAL CERTIFICATE</Text>

        <View style={s.meta}>
          <Text>TIN: {companyTin || 'N/A'}</Text>
          <Text>Date: {fmtDate(date)}</Text>
        </View>

        <Text style={s.addressee}><Text style={s.bold}>To:</Text>  {postOfficeAddressee}</Text>
        <Text style={s.salute}>To Whom It May Concern,</Text>

        <Text style={s.body}>
          {'This is to certify that your office has received '}
          <Text style={s.bold}>{numberToWords(count)}</Text>
          {' mails for \'Absence Without Official Leave\' (AWOL) status in EAGLEWATCH SECURITY SERVICES.'}
        </Text>

        {/* Table */}
        <View style={s.tableHead}>
          <Text style={[s.cNo,  s.thCell]}>No.</Text>
          <Text style={[s.cReg, s.thCell]}>Registry Receipt</Text>
          <Text style={[s.cName,s.thCell]}>Name</Text>
          <Text style={[s.cAddr,s.thCell]}>Address</Text>
        </View>
        {rows.map((r, i) => (
          <View key={r.no} style={i % 2 === 0 ? s.row : s.rowAlt}>
            <Text style={s.cNo}>{r.no}</Text>
            <Text style={s.cReg}>{r.registryReceipt}</Text>
            <Text style={s.cName}>{r.name}</Text>
            <Text style={s.cAddr}>{r.address}</Text>
          </View>
        ))}

        {/* Signatories */}
        <View style={s.sigRow}>
          <View style={s.sigBlock}>
            <Text style={s.sigLabel}>Prepared by:</Text>
            <Text style={s.sigName}>{signatories.preparedByName || '_______________________'}</Text>
            <Text style={s.sigTitle}>{signatories.preparedByTitle}</Text>
          </View>
          <View style={s.sigBlock}>
            <Text style={s.sigLabel}>Noted by:</Text>
            <Text style={s.sigName}>{signatories.notedByName || '_______________________'}</Text>
            <Text style={s.sigTitle}>{signatories.notedByTitle}</Text>
          </View>
        </View>
      </Page>
    </Document>
  )
}
