// lib/doc201/pdf/ClinicBatchPdf.tsx
//
// The clinic's paper run sheet for one month's APE / Chest PA batch: grouped
// by detachment, one row per guard-document, with blank Schedule and Remarks
// columns the clinic fills in by hand. Those blank columns are PR4's paper
// predecessor (bulk direct-entry of clinic results).
//
// Landscape LETTER, and it STAYS landscape even though the sibling chase PDFs
// (Detachment201Pdf / BulkChase201Pdf) moved to portrait. Different reason:
// this sheet's fixed columns already total 510pt (70+180+80+70+110) before the
// flexed Remarks column the clinic writes in by hand. Portrait's 556pt of
// usable width would leave Remarks ~46pt — unwritable. Landscape leaves ~226pt.
// Don't "fix" this to match the chase sheets.
import React from 'react'
import path from 'path'
import { Document, Page, Text, View, Image, Font, StyleSheet } from '@react-pdf/renderer'
import type { ClinicGroup } from '../clinic-batch-load'

const FONT_DIR = path.join(process.cwd(), 'public', 'fonts')
Font.register({
  family: 'Arimo',
  fonts: [
    { src: path.join(FONT_DIR, 'Arimo-Regular.ttf'), fontWeight: 'normal' },
    { src: path.join(FONT_DIR, 'Arimo-Bold.ttf'), fontWeight: 'bold' },
  ],
})

const COLORS = { ink: '#111827', muted: '#6b7280', border: '#d1d5db', zebra: '#f9fafb' }

const styles = StyleSheet.create({
  page: { fontFamily: 'Arimo', fontSize: 9, color: COLORS.ink, paddingTop: 28, paddingBottom: 36, paddingHorizontal: 28 },
  letterhead: { paddingBottom: 6, borderBottomWidth: 1, borderBottomColor: COLORS.border },
  // Explicit numeric width — a percentage width collapses the Image to zero height.
  banner: { width: 493, height: 54, alignSelf: 'center' },
  contactEmail: { fontSize: 7.5, color: COLORS.muted, textAlign: 'center', marginTop: 4 },
  doubleRule: { marginTop: 2, borderTopWidth: 1, borderTopColor: COLORS.ink },
  title: { fontSize: 13, fontWeight: 'bold', marginTop: 10 },
  meta: { fontSize: 8, color: COLORS.muted, marginTop: 2 },
  backlog: { fontSize: 8, color: COLORS.ink, marginTop: 6 },
  detHeader: { marginTop: 12, marginBottom: 3, fontSize: 10, fontWeight: 'bold' },
  row: { flexDirection: 'row', borderBottomWidth: 0.5, borderBottomColor: COLORS.border, paddingVertical: 3 },
  headRow: { flexDirection: 'row', borderBottomWidth: 1, borderBottomColor: COLORS.ink, paddingBottom: 3 },
  zebra: { backgroundColor: COLORS.zebra },
  cCode: { width: 70 },
  cName: { width: 180 },
  cDoc: { width: 80 },
  cExpiry: { width: 70 },
  cSchedule: { width: 110 },
  cRemarks: { flexGrow: 1 },
  head: { fontWeight: 'bold', fontSize: 8.5 },
  footer: { position: 'absolute', bottom: 16, left: 28, right: 28, fontSize: 7.5, color: COLORS.muted, textAlign: 'center' },
  // Sits just above the page number, inside the page's 36pt bottom padding, and
  // is `fixed` so a worksheet that runs to six pages states its provenance on
  // every one of them — the sheet gets split across clinic staff in practice.
  basisFooter: { position: 'absolute', bottom: 26, left: 28, right: 28, fontSize: 7, color: COLORS.muted, textAlign: 'center' },
})

export interface ClinicBatchPdfData {
  monthLabel: string
  scopeLabel: string
  generatedOn: string
  overdueNote: string | null
  /** "Basis: …" — which import the expiry dates on this sheet came from, per
   *  document type. Null only when the type scope is empty. */
  basisNote: string | null
  groups: ClinicGroup[]
  totalGuards: number
  totalDocs: number
}

export default function ClinicBatchPdf({ data }: { data: ClinicBatchPdfData }) {
  const bannerPath = path.join(process.cwd(), 'public', 'letterhead-banner.png')
  return (
    <Document>
      <Page size="LETTER" orientation="landscape" style={styles.page}>
        <View style={styles.letterhead}>
          <Image src={bannerPath} style={styles.banner} />
          <Text style={styles.contactEmail}>Email: eaglewatch9002@eaglewatch.ph</Text>
        </View>
        <View style={styles.doubleRule} />

        <Text style={styles.title}>Clinic batch — {data.monthLabel}</Text>
        <Text style={styles.meta}>
          {data.scopeLabel} · {data.totalGuards} guards, {data.totalDocs} documents due this month ·
          Generated {data.generatedOn}
        </Text>
        {data.overdueNote ? <Text style={styles.backlog}>{data.overdueNote}</Text> : null}

        {data.groups.map((g) => (
          // The group itself is wrap-able (no wrap={false} here) — real
          // detachments run 60-90 guards/month, taller than one page, and a
          // block that can't be pushed intact gets clipped instead of
          // paginated. Only each ROW is wrap={false} (never split a guard's
          // row across pages) and the header row is `fixed` so it repeats on
          // every continuation page. Mirrors Detachment201Pdf's GridTable /
          // BulkChase201Pdf's cover index — see those files' `wrap={false}`
          // row + `fixed` header-row pattern.
          <View key={g.detachmentId ?? 'unassigned'}>
            <Text style={styles.detHeader}>
              {g.detachmentName} — {g.guardCount} guard{g.guardCount === 1 ? '' : 's'}
            </Text>
            <View style={styles.headRow} fixed>
              <Text style={[styles.cCode, styles.head]}>Guard code</Text>
              <Text style={[styles.cName, styles.head]}>Name</Text>
              <Text style={[styles.cDoc, styles.head]}>Document</Text>
              <Text style={[styles.cExpiry, styles.head]}>Expiry</Text>
              <Text style={[styles.cSchedule, styles.head]}>Schedule</Text>
              <Text style={[styles.cRemarks, styles.head]}>Remarks</Text>
            </View>
            {g.rows.map((r, i) => (
              <View key={`${r.guardName}-${r.docLabel}-${i}`} style={[styles.row, ...(i % 2 ? [styles.zebra] : [])]} wrap={false}>
                <Text style={styles.cCode}>{r.guardCode ?? '—'}</Text>
                <Text style={styles.cName}>{r.guardName}</Text>
                <Text style={styles.cDoc}>{r.docLabel}</Text>
                <Text style={styles.cExpiry}>{r.expiryDate}</Text>
                <Text style={styles.cSchedule}> </Text>
                <Text style={styles.cRemarks}> </Text>
              </View>
            ))}
          </View>
        ))}

        {data.groups.length === 0 ? (
          <Text style={styles.meta}>No documents due in this month for the selected scope.</Text>
        ) : null}

        {data.basisNote ? (
          <Text style={styles.basisFooter} fixed>
            {data.basisNote}
          </Text>
        ) : null}

        <Text
          style={styles.footer}
          render={({ pageNumber, totalPages }) => `Page ${pageNumber} of ${totalPages}`}
          fixed
        />
      </Page>
    </Document>
  )
}
