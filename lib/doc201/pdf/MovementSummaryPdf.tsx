// lib/doc201/pdf/MovementSummaryPdf.tsx
//
// Letterhead management report comparing the two most recent committed
// 201-list imports (PR3 Task 11) — the download behind the Overview tab's
// Movement Summary "Download PDF" button. Mirrors the on-screen
// MovementSummarySection's 5 cards + reconciliation list. Pure data-in /
// Document-out (no Supabase, no next/headers) so it's directly testable
// with renderToBuffer.
//
// Letterhead skeleton mirrors Detachment201Pdf.tsx exactly (493×54
// explicit-width banner — a percentage width collapses the Image to zero
// height — + the contact-email line + doubleRule).

import path from 'path'
import { Document, Page, Text, View, Image, StyleSheet, Font } from '@react-pdf/renderer'
import { UNCOUNTED_TOTALS_TEXT, type MovementSummary } from '@/lib/doc201/movement'

const FONT_DIR = path.join(process.cwd(), 'public', 'fonts')
Font.register({
  family: 'Arimo',
  fonts: [
    { src: path.join(FONT_DIR, 'Arimo-Regular.ttf'), fontWeight: 'normal' },
    { src: path.join(FONT_DIR, 'Arimo-Bold.ttf'), fontWeight: 'bold' },
  ],
})

export interface MovementSummaryPdfData {
  generatedOn: string
  prevLabel: string
  currLabel: string
  summary: MovementSummary
}

const COLORS = {
  ink: '#0f172a',
  text: '#1e293b',
  muted: '#475569',
  faint: '#64748b',
  border: '#cbd5e1',
  borderLt: '#e2e8f0',
  red: '#b91c1c',
  emerald: '#047857',
}

const styles = StyleSheet.create({
  page: { paddingTop: 42, paddingBottom: 42, paddingHorizontal: 42, fontSize: 9, fontFamily: 'Arimo', color: COLORS.text },

  // Letterhead — see Detachment201Pdf.tsx / PromotionOrderPdf.tsx: explicit
  // numeric width, a percentage width collapses the Image to zero height.
  letterhead: { paddingBottom: 6, borderBottomWidth: 1, borderBottomColor: COLORS.border },
  banner: { width: 493, height: 54, alignSelf: 'center' },
  contactEmail: { fontSize: 7.5, color: COLORS.muted, textAlign: 'center', marginTop: 4 },
  doubleRule: { marginTop: 2, borderTopWidth: 1, borderTopColor: COLORS.ink },

  titleWrap: { marginTop: 14, marginBottom: 4, alignItems: 'center' },
  title: { fontSize: 13, fontWeight: 'bold', color: COLORS.ink, textAlign: 'center' },
  subtitle: { fontSize: 8, color: COLORS.faint, textAlign: 'center', marginBottom: 12 },

  cardRow: { flexDirection: 'row', gap: 6, marginTop: 4, marginBottom: 16 },
  card: { flex: 1, borderWidth: 1, borderColor: COLORS.border, borderRadius: 3, padding: 6 },
  cardValue: { fontSize: 14, fontWeight: 'bold' },
  // "Not available" is wider than a fifth of the page at the number size.
  cardValueText: { fontSize: 10 },
  cardLabel: { fontSize: 7, color: COLORS.faint, marginTop: 2 },

  sectionHead: { fontSize: 10, fontWeight: 'bold', color: COLORS.ink, marginTop: 6, marginBottom: 6, paddingBottom: 2, borderBottomWidth: 1, borderBottomColor: COLORS.borderLt },

  row: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 4, borderBottomWidth: 0.5, borderBottomColor: COLORS.borderLt },
  rowLabel: { fontSize: 9 },
  rowLabelBold: { fontSize: 9, fontWeight: 'bold' },
  rowValue: { fontSize: 9 },
  rowValueBold: { fontSize: 9, fontWeight: 'bold' },
  deltaPositive: { color: COLORS.red },
  deltaNegative: { color: COLORS.emerald },

  footer: { position: 'absolute', bottom: 18, right: 42, fontSize: 7.5, color: COLORS.faint, textAlign: 'right' },
})

const NOT_AVAILABLE = 'Not available'

function CardValue({ value, tone }: { value: string | number; tone?: 'red' | 'emerald' }) {
  const color = tone === 'red' ? COLORS.red : tone === 'emerald' ? COLORS.emerald : COLORS.ink
  return <Text style={[styles.cardValue, { color }, value === NOT_AVAILABLE ? styles.cardValueText : {}]}>{value}</Text>
}

export default function MovementSummaryPdf({ data }: { data: MovementSummaryPdfData }) {
  const bannerPath = path.join(process.cwd(), 'public', 'letterhead-banner.png')
  const { summary } = data

  const { netChange } = summary
  const netTone = netChange === null ? undefined : netChange > 0 ? 'red' : netChange < 0 ? 'emerald' : undefined
  const netValue =
    netChange === null ? NOT_AVAILABLE : netChange > 0 ? `+${netChange}` : netChange < 0 ? `−${Math.abs(netChange)}` : '0'

  const cards: { value: string | number; label: string; tone?: 'red' | 'emerald' }[] = [
    { value: summary.renewedGuards, label: `Guards renewed (${summary.renewedClearedDocs} docs cleared)`, tone: 'emerald' },
    { value: summary.newlyExpiredDocs, label: `Newly expired docs (${summary.newlyExpiredGuards} guards)`, tone: 'red' },
    { value: netValue, label: 'Net change in expired total', tone: netTone },
    { value: summary.backlogGuards, label: `New guards w/ expired docs (${summary.backlogDocs} docs)`, tone: 'red' },
    { value: summary.leftScope ?? NOT_AVAILABLE, label: 'Left active scope' },
  ]

  const subtitle = `Comparing imports ${data.prevLabel} → ${data.currLabel} · Generated ${data.generatedOn}`

  return (
    <Document title="201 Compliance Movement Report">
      <Page size="LETTER" style={styles.page}>
        {/* Letterhead */}
        <View style={styles.letterhead}>
          <Image src={bannerPath} style={styles.banner} />
          <Text style={styles.contactEmail}>Email: eaglewatch9002@eaglewatch.ph</Text>
        </View>
        <View style={styles.doubleRule} />

        {/* Title */}
        <View style={styles.titleWrap}>
          <Text style={styles.title}>201 Compliance Movement Report</Text>
          <Text style={styles.subtitle}>{subtitle}</Text>
        </View>

        {/* 5-card row */}
        <View style={styles.cardRow}>
          {cards.map((c, i) => (
            <View key={i} style={styles.card}>
              <CardValue value={c.value} tone={c.tone} />
              <Text style={styles.cardLabel}>{c.label}</Text>
            </View>
          ))}
        </View>

        {/* Reconciliation */}
        <Text style={styles.sectionHead}>Reconciliation</Text>
        {netChange === null && <Text style={styles.rowLabel}>{UNCOUNTED_TOTALS_TEXT}</Text>}
        {summary.reconciliation.map((row, i) => {
          const isEdge = i === 0 || i === summary.reconciliation.length - 1
          const deltaTone = row.delta != null ? (row.delta > 0 ? styles.deltaPositive : row.delta < 0 ? styles.deltaNegative : undefined) : undefined
          return (
            <View key={i} style={styles.row}>
              <Text style={isEdge ? styles.rowLabelBold : styles.rowLabel}>{row.label}</Text>
              <Text style={isEdge ? styles.rowValueBold : styles.rowValue}>
                {row.delta != null && (
                  <Text style={deltaTone}>{row.delta > 0 ? `+${row.delta}` : row.delta}{'  →  '}</Text>
                )}
                {row.running}
              </Text>
            </View>
          )
        })}

        <Text
          style={styles.footer}
          fixed
          render={({ pageNumber, totalPages }) => `Page ${pageNumber} of ${totalPages}`}
        />
      </Page>
    </Document>
  )
}
