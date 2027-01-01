// Layout 1 of a saved promotion order: one <Page> of a Document. components/promotion-order/OrderSheet.tsx is its on-screen twin.
// A change to how it looks is a new version file, not an edit of this one.
import { Image, Page, StyleSheet, Text, View } from '@react-pdf/renderer'
import path from 'path'
import { amountText } from '../amount'
import { formatShortDate } from '../format-pure'
import { SHEET_BODY, SHEET_EMAIL, SHEET_TITLE, signatureRows, type SheetData } from '../sheet'
import './fonts'

const ink = '#0f172a'
const muted = '#475569'
const faint = '#64748b'
const border = '#cbd5e1'
const light = '#e2e8f0'
const head = { fontWeight: 'bold', fontSize: 8.5, textTransform: 'uppercase', letterSpacing: 0.4 } as const

const styles = StyleSheet.create({
  page: { padding: 24, fontSize: 10, fontFamily: 'Arimo', color: '#1e293b' },
  frame: { flex: 1, borderWidth: 1, borderColor: border, paddingVertical: 22, paddingHorizontal: 26 },
  letterhead: { paddingBottom: 6, borderBottomWidth: 1, borderBottomColor: border },
  // The banner is about 9.16:1; a percentage width collapses it to zero height.
  banner: { width: 493, height: 54, alignSelf: 'center' },
  email: { fontSize: 7.5, color: muted, textAlign: 'center', marginTop: 4 },
  doubleRule: { marginTop: 2, borderTopWidth: 1, borderTopColor: ink },
  number: { fontSize: 20, fontWeight: 'bold', color: ink, textAlign: 'right', marginTop: 8 },
  titleWrap: { marginTop: 8, marginBottom: 10, alignItems: 'center' },
  title: { fontSize: 13, fontWeight: 'bold', letterSpacing: 0.6, paddingBottom: 3, borderBottomWidth: 2, borderBottomColor: ink },
  card: { borderWidth: 1, borderColor: light, backgroundColor: '#f8fafc', borderRadius: 3, marginBottom: 10 },
  cardRow: { flexDirection: 'row', paddingHorizontal: 10, paddingVertical: 5, borderBottomWidth: 1, borderBottomColor: light },
  cardLabel: { width: 80, fontWeight: 'bold', color: muted },
  cardValue: { flex: 1, color: ink },
  body: { marginBottom: 12, textAlign: 'justify', lineHeight: 1.5 },
  tableHead: { flexDirection: 'row', backgroundColor: '#f1f5f9', borderBottomWidth: 1.5, borderBottomColor: ink, paddingVertical: 3.5, paddingHorizontal: 4 },
  row: { flexDirection: 'row', paddingVertical: 2.5, paddingHorizontal: 4 },
  alt: { backgroundColor: '#f8fafc' },
  tableBottom: { borderTopWidth: 1, borderTopColor: ink },
  num: { width: 20 },
  name: { width: '29%', paddingRight: 4 },
  position: { width: '17%', paddingRight: 4 },
  since: { width: '18%', paddingRight: 4 },
  allowance: { flex: 1, textAlign: 'right' },
  siteName: { fontSize: 7.5, color: faint },
  date: { fontSize: 9, color: muted },
  signatures: { marginTop: 32 },
  reviewRow: { flexDirection: 'row', gap: 18, marginBottom: 18 },
  approvalRow: { flexDirection: 'row', gap: 18, justifyContent: 'flex-end', width: '66%', alignSelf: 'flex-end' },
  block: { flex: 1 },
  role: { fontSize: 8.5, fontWeight: 'bold', color: muted, textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 30 },
  line: { borderBottomWidth: 1, borderBottomColor: ink },
  signName: { fontSize: 10.5, fontWeight: 'bold', color: ink, marginTop: 3 },
  signTitle: { fontSize: 8.5, color: muted },
  footer: { marginTop: 16, paddingTop: 5, borderTopWidth: 1, borderTopColor: light, flexDirection: 'row', justifyContent: 'space-between' },
  footerText: { fontSize: 7.5, color: faint, lineHeight: 1.4 },
  official: { fontWeight: 'bold', textTransform: 'uppercase', letterSpacing: 0.5 },
  cancelled: { position: 'absolute', top: 360, left: 40, right: 40, textAlign: 'center', fontSize: 80, fontWeight: 'bold', color: '#b91c1c', opacity: 0.25, transform: 'rotate(-35deg)' },
  pageNumber: { position: 'absolute', bottom: 9, right: 24, fontSize: 7.5, color: faint, fontFamily: 'Courier' },
})

function Signature({ s }: { s: SheetData['signatures'][number] }) {
  return (
    <View style={styles.block}>
      <Text style={styles.role}>{s.roleLabel}:</Text>
      <View style={styles.line} />
      <Text style={styles.signName}>{s.name}</Text>
      <Text style={styles.signTitle}>{s.title ?? ''}</Text>
    </View>
  )
}

export default function PromotionOrderSheetV1({ data }: { data: SheetData }) {
  const { review, approval } = signatureRows(data.signatures)
  const card = [['Detachment', data.header.siteNames.join(' / ')], ['Location', data.header.location], ['Date', data.header.dateText]]
  return (
    <Page size="A4" style={styles.page}>
      <View style={styles.frame}>
        <View style={styles.letterhead}>
          <Image src={path.join(process.cwd(), 'public', 'letterhead-banner.png')} style={styles.banner} />
          <Text style={styles.email}>{SHEET_EMAIL}</Text>
        </View>
        <View style={styles.doubleRule} />
        {data.number && <Text style={styles.number}>{data.number}</Text>}
        <View style={styles.titleWrap}>
          <Text style={styles.title}>{SHEET_TITLE}</Text>
        </View>
        <View style={styles.card}>
          {card.map(([label, value]) => (
            <View key={label} style={styles.cardRow}>
              <Text style={styles.cardLabel}>{label}</Text>
              <Text style={styles.cardValue}>{value}</Text>
            </View>
          ))}
        </View>
        <Text style={styles.body}>{SHEET_BODY}</Text>
        <View>
          <View style={styles.tableHead}>
            <Text style={[styles.num, head]}>#</Text>
            <Text style={[styles.name, head]}>Name</Text>
            <Text style={[styles.position, head]}>Position</Text>
            <Text style={[styles.since, head]}>Supervisor since</Text>
            <Text style={[styles.since, head]}>In this position since</Text>
            <Text style={[styles.allowance, head]}>Allowance</Text>
          </View>
          {data.lines.map((l, i) => (
            <View key={l.printNo} style={i % 2 === 1 ? [styles.row, styles.alt] : styles.row} wrap={false}>
              <Text style={[styles.num, styles.date]}>{i + 1}</Text>
              <View style={styles.name}>
                <Text>{l.name}</Text>
                {l.siteName && <Text style={styles.siteName}>{l.siteName}</Text>}
              </View>
              <Text style={styles.position}>{l.label}</Text>
              <Text style={[styles.since, styles.date]}>{formatShortDate(l.supervisorSince)}</Text>
              <Text style={[styles.since, styles.date]}>{formatShortDate(l.positionSince)}</Text>
              <Text style={styles.allowance}>{amountText(l.amount)}</Text>
            </View>
          ))}
          <View style={styles.tableBottom} />
        </View>
        <View style={styles.signatures} wrap={false}>
          {review.length > 0 && <View style={styles.reviewRow}>{review.map((s, i) => <Signature key={i} s={s} />)}</View>}
          {approval.length > 0 && <View style={styles.approvalRow}>{approval.map((s, i) => <Signature key={i} s={s} />)}</View>}
        </View>
        <View style={styles.footer}>
          <View>
            <Text style={[styles.footerText, styles.official]}>Official — Internal Use Only</Text>
            <Text style={styles.footerText}>Generated {data.header.generatedAt}</Text>
          </View>
          <Text style={[styles.footerText, { fontFamily: 'Courier' }]}>{data.number ?? ''}</Text>
        </View>
      </View>
      {data.cancelled && <Text fixed style={styles.cancelled}>CANCELLED</Text>}
      {/* react-pdf fills a render prop only on a `fixed` element. */}
      <Text fixed style={styles.pageNumber} render={({ pageNumber, totalPages }) => `Page ${pageNumber} of ${totalPages}`} />
    </Page>
  )
}
