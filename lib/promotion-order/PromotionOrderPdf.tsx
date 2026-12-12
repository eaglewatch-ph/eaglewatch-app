// @react-pdf/renderer Document used by the Promotion Order download
// endpoint. Layout mirrors the HTML preview at
// app/dashboard/admin/human-resources/employees/[id]/promotion-order/
// page.tsx so the on-screen preview and the downloaded PDF visually
// agree. Keep changes here in lock-step with the preview.

import { Document, Page, Text, View, Image, StyleSheet, Font } from '@react-pdf/renderer'
import path from 'path'
import { formatAllowance, formatShortDate, type PromotionOrderData, type PromotionOrderSignatory } from './format-pure'

// The built-in Helvetica has no Philippine Peso glyph (₱, U+20B1) — it
// rendered as "±". Register Arimo (Apache-2.0, metric-compatible with
// Helvetica/Arial so the layout is unchanged) which includes ₱, and use
// it as the document's base font. Read from public/ at runtime, the same
// proven path the logo/banner use (works on Vercel serverless).
const FONT_DIR = path.join(process.cwd(), 'public', 'fonts')
Font.register({
  family: 'Arimo',
  fonts: [
    { src: path.join(FONT_DIR, 'Arimo-Regular.ttf'), fontWeight: 'normal' },
    { src: path.join(FONT_DIR, 'Arimo-Bold.ttf'), fontWeight: 'bold' },
  ],
})

const COLORS = {
  ink:       '#0f172a',
  text:      '#1e293b',
  muted:     '#475569',
  faint:     '#64748b',
  border:    '#cbd5e1',
  borderLt:  '#e2e8f0',
  rowAlt:    '#f8fafc',
  headerFill:'#f1f5f9',
}

const styles = StyleSheet.create({
  page: { paddingTop: 24, paddingBottom: 24, paddingHorizontal: 24, fontSize: 10, fontFamily: 'Arimo', color: COLORS.text },
  frame: {
    flex: 1, borderWidth: 1, borderColor: COLORS.border,
    paddingTop: 22, paddingBottom: 22, paddingHorizontal: 26, position: 'relative',
  },

  // Letterhead (official banner). The banner is 2804×306 (≈9.16:1); the
  // frame's inner content width is ≈493pt, so give the Image an explicit
  // numeric width and let react-pdf scale the height by aspect ratio.
  // (A percentage width collapses the Image to zero height.)
  letterhead: { paddingBottom: 6, borderBottomWidth: 1, borderBottomColor: COLORS.border },
  banner: { width: 493, height: 54, alignSelf: 'center' },
  contactEmail: { fontSize: 7.5, color: COLORS.muted, textAlign: 'center', marginTop: 4 },
  doubleRule: { marginTop: 2, borderTopWidth: 1, borderTopColor: COLORS.ink },

  // Title
  titleWrap: { marginTop: 14, marginBottom: 10, alignItems: 'center' },
  title: { fontSize: 13, fontWeight: 'extrabold', letterSpacing: 0.6, paddingBottom: 3, borderBottomWidth: 2, borderBottomColor: COLORS.ink },

  // Header info card
  card: { borderWidth: 1, borderColor: COLORS.borderLt, backgroundColor: '#f8fafc', borderRadius: 3, marginBottom: 10 },
  cardRow: { flexDirection: 'row', alignItems: 'flex-start', paddingHorizontal: 10, paddingVertical: 5, borderBottomWidth: 1, borderBottomColor: COLORS.borderLt },
  cardRowLast: { flexDirection: 'row', alignItems: 'flex-start', paddingHorizontal: 10, paddingVertical: 5 },
  cardLabel: { width: 80, fontWeight: 'bold', color: COLORS.muted, fontSize: 10 },
  cardValue: { flex: 1, color: COLORS.ink, fontSize: 10 },

  // Body
  body: { marginBottom: 12, textAlign: 'justify', color: COLORS.text, lineHeight: 1.5 },

  // Table
  table: { marginBottom: 16 },
  tableHead: { flexDirection: 'row', backgroundColor: COLORS.headerFill, borderBottomWidth: 1.5, borderBottomColor: COLORS.ink, paddingVertical: 3.5, paddingHorizontal: 4 },
  thNum:   { width: 24, fontWeight: 'bold', fontSize: 9, textTransform: 'uppercase', letterSpacing: 0.4 },
  thName:  { width: '34%', fontWeight: 'bold', fontSize: 9, textTransform: 'uppercase', letterSpacing: 0.4 },
  thPos:   { width: '23%', fontWeight: 'bold', fontSize: 9, textTransform: 'uppercase', letterSpacing: 0.4 },
  thStart: { width: '20%', fontWeight: 'bold', fontSize: 9, textTransform: 'uppercase', letterSpacing: 0.4 },
  thAllow: { flex: 1, fontWeight: 'bold', fontSize: 9, textAlign: 'right', textTransform: 'uppercase', letterSpacing: 0.4 },
  tr:      { flexDirection: 'row', paddingVertical: 2.5, paddingHorizontal: 4 },
  trAlt:   { flexDirection: 'row', paddingVertical: 2.5, paddingHorizontal: 4, backgroundColor: COLORS.rowAlt },
  tdNum:   { width: 24, fontFamily: 'Courier', fontSize: 9, color: COLORS.faint },
  tdName:  { width: '34%' },
  tdPos:   { width: '23%' },
  tdStart: { width: '20%', fontSize: 9, color: COLORS.muted },
  tdAllow: { flex: 1, textAlign: 'right' },
  tableBottom: { borderTopWidth: 1, borderTopColor: COLORS.ink, marginTop: 0 },

  // Signatures
  signaturesWrap: { marginTop: 16 },
  reviewRow:    { flexDirection: 'row', gap: 18, marginBottom: 18 },
  approvalRow:  { flexDirection: 'row', gap: 18, justifyContent: 'flex-end', width: '66%', alignSelf: 'flex-end' },
  sigBlock:     { flex: 1 },
  sigRoleLabel: { fontSize: 8.5, fontWeight: 'bold', color: COLORS.muted, textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 30 },
  sigLine:      { borderBottomWidth: 1, borderBottomColor: COLORS.ink },
  sigName:      { fontSize: 10.5, fontWeight: 'bold', color: COLORS.ink, marginTop: 3 },
  sigTitle:     { fontSize: 8.5, color: COLORS.muted },

  // Footer
  footer: { marginTop: 16, paddingTop: 5, borderTopWidth: 1, borderTopColor: COLORS.borderLt, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-end' },
  footerLeft:  { fontSize: 7.5, color: COLORS.faint, lineHeight: 1.4 },
  footerRight: { fontSize: 7.5, color: COLORS.faint, textAlign: 'right', lineHeight: 1.4 },
  pageNumber: { position: 'absolute', bottom: 9, right: 24, fontSize: 7.5, color: COLORS.faint, fontFamily: 'Courier' },
  footerOfficial: { fontWeight: 'bold', textTransform: 'uppercase', letterSpacing: 0.5 },
})

function splitSignatories(signatories: PromotionOrderSignatory[]) {
  const review: PromotionOrderSignatory[] = []
  const approval: PromotionOrderSignatory[] = []
  for (const s of signatories) {
    if (/^approved\b/i.test(s.role_label)) approval.push(s)
    else review.push(s)
  }
  return { review, approval }
}

export default function PromotionOrderPdf({ data }: { data: PromotionOrderData }) {
  const bannerPath = path.join(process.cwd(), 'public', 'letterhead-banner.png')
  const { review, approval } = splitSignatories(data.signatories)

  return (
    <Document>
      <Page size="A4" style={styles.page}>
        <View style={styles.frame}>
          {/* A. Letterhead — official banner */}
          <View style={styles.letterhead}>
            <Image src={bannerPath} style={styles.banner} />
            <Text style={styles.contactEmail}>Email: eaglewatch9002@eaglewatch.ph</Text>
          </View>
          <View style={styles.doubleRule} />

          {/* C. Title */}
          <View style={styles.titleWrap}>
            <Text style={styles.title}>PROMOTION / REITERATION OF POSITION-RANK</Text>
          </View>

          {/* D. Header info card */}
          <View style={styles.card}>
            <View style={styles.cardRow}>
              <Text style={styles.cardLabel}>Detachment</Text>
              <Text style={styles.cardValue}>{data.detachmentName}</Text>
            </View>
            <View style={styles.cardRow}>
              <Text style={styles.cardLabel}>Location</Text>
              <Text style={styles.cardValue}>{data.location}</Text>
            </View>
            <View style={styles.cardRowLast}>
              <Text style={styles.cardLabel}>Date</Text>
              <Text style={styles.cardValue}>{data.date}</Text>
            </View>
          </View>

          {/* Body */}
          <Text style={styles.body}>
            This is to officially announce the transient promotion and/or reiteration
            of the following personnel to the indicated position opposite their names.
            Please accord the following respect to the designated officer/s. This
            order is effective as dated above and supersedes all other instructions
            and/or orders.
          </Text>

          {/* E. Table */}
          <View style={styles.table}>
            <View style={styles.tableHead}>
              <Text style={styles.thNum}>#</Text>
              <Text style={styles.thName}>Name</Text>
              <Text style={styles.thPos}>Position</Text>
              <Text style={styles.thStart}>Start Date</Text>
              <Text style={styles.thAllow}>Allowance</Text>
            </View>
            {data.rows.map((r, i) => (
              <View key={r.employee_id} style={i % 2 === 1 ? styles.trAlt : styles.tr}>
                <Text style={styles.tdNum}>{i + 1}</Text>
                <Text style={styles.tdName}>{r.name}</Text>
                <Text style={styles.tdPos}>{r.label}</Text>
                <Text style={styles.tdStart}>{formatShortDate(r.start_date)}</Text>
                <Text style={styles.tdAllow}>{formatAllowance(r.allowance_raw)}</Text>
              </View>
            ))}
            {data.rows.length > 0 && <View style={styles.tableBottom} />}
          </View>

          {/* F. Signatures */}
          <View style={styles.signaturesWrap}>
            {review.length > 0 && (
              <View style={styles.reviewRow}>
                {review.map((s, i) => (
                  <SignatureBlock key={`r-${i}`} role={s.role_label} name={s.name} title={s.title} />
                ))}
              </View>
            )}
            {approval.length > 0 && (
              <View style={styles.approvalRow}>
                {approval.map((s, i) => (
                  <SignatureBlock key={`a-${i}`} role={s.role_label} name={s.name} title={s.title} />
                ))}
              </View>
            )}
          </View>

          {/* G. Footer */}
          <View style={styles.footer}>
            <View style={{ flex: 1 }}>
              <Text style={[styles.footerLeft, styles.footerOfficial]}>Official — Internal Use Only</Text>
              <Text style={styles.footerLeft}>Generated {data.generatedAt}</Text>
            </View>
            <View style={{ flex: 1 }}>
              <Text style={[styles.footerRight, { fontFamily: 'Courier' }]}>{data.referenceNumber}</Text>
            </View>
          </View>
        </View>
        {/* Page counter pinned below the frame on every page. react-pdf only
            fills a render prop on a `fixed` element — an in-flow one renders
            empty — and a long roster wraps onto more pages. */}
        <Text
          fixed
          style={styles.pageNumber}
          render={({ pageNumber, totalPages }) => `Page ${pageNumber} of ${totalPages}`}
        />
      </Page>
    </Document>
  )
}

function SignatureBlock({ role, name, title }: { role: string; name: string; title: string }) {
  return (
    <View style={styles.sigBlock}>
      <Text style={styles.sigRoleLabel}>{role}:</Text>
      <View style={styles.sigLine} />
      <Text style={styles.sigName}>{name}</Text>
      <Text style={styles.sigTitle}>{title}</Text>
    </View>
  )
}
