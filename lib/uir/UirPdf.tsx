// lib/uir/UirPdf.tsx
// Branded single-UIR PDF (Phase 4). SERVER-ONLY — imports @react-pdf/renderer
// + the shared letterhead kit. NEVER import from a 'use client' file; reach it
// only from the nodejs route handler (app/api/uir/[id]/pdf/route.tsx).
//
// Walks the SAME section model the clipboard copy uses (buildUirSections) so
// the printed report and the copied report never drift. No ₱ glyph anywhere →
// built-in Helvetica is fine (no Arimo registration). PHT on the timestamp.

import { Document, Page, Text, View, StyleSheet } from '@react-pdf/renderer'
import { Letterhead, pdfStyles, PDF_COLORS } from '@/lib/dashboard/export/pdf/styles'
import { buildUirSections, type UirForCopy } from './format-uir-copy'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

const s = StyleSheet.create({
  sectionLabel: {
    fontSize: 9,
    fontFamily: 'Helvetica-Bold',
    color: PDF_COLORS.navy,
    textTransform: 'uppercase' as const,
    letterSpacing: 0.8,
    marginTop: 12,
    marginBottom: 4,
    borderBottomWidth: 0.5,
    borderBottomColor: PDF_COLORS.borderLt,
    paddingBottom: 2,
  },
  row: { flexDirection: 'row', marginVertical: 1.5 },
  rowLabel: { width: 110, fontSize: 9, fontFamily: 'Helvetica-Bold', color: PDF_COLORS.muted },
  rowValue: { flex: 1, fontSize: 9, color: PDF_COLORS.ink },
  note: { fontSize: 8, color: PDF_COLORS.faint, marginTop: 12, fontStyle: 'italic' },
  footer: {
    position: 'absolute',
    bottom: 18,
    left: 28,
    right: 28,
    fontSize: 7,
    color: PDF_COLORS.faint,
    textAlign: 'center' as const,
  },
})

function nowPht(): string {
  return formatPhtDateTime(new Date(), 'medium')
}

function Section({ heading, rows }: { heading: string; rows: { label: string; value: string }[] }) {
  // The section flows across pages (no outer wrap={false}) so a long narrative
  // spills onto page 2 instead of being clipped; `minPresenceAhead` keeps the
  // heading from being orphaned at a page bottom, and each short label/value
  // row stays intact with wrap={false}.
  return (
    <View>
      <Text style={s.sectionLabel} minPresenceAhead={40}>{heading}</Text>
      {rows.map((r, i) => (
        <View key={i} style={s.row} wrap={false}>
          <Text style={s.rowLabel}>{r.label}</Text>
          <Text style={s.rowValue}>{r.value}</Text>
        </View>
      ))}
    </View>
  )
}

export function UirPdf({ uir, photoCount = 0 }: { uir: UirForCopy; photoCount?: number }) {
  const sections = buildUirSections(uir)
  const refLabel = uir.uir_ref ?? uir.id
  const meta = [
    ...(uir.uir_ref ? [{ label: 'Ref', value: uir.uir_ref }] : []),
    { label: 'Generated', value: nowPht() },
  ]
  return (
    <Document title={`UIR ${refLabel}`}>
      <Page size="A4" style={pdfStyles.page}>
        <Letterhead title="UNUSUAL INCIDENT REPORT" meta={meta} />
        <Section heading="Incident details" rows={sections.identity} />
        <Section heading="5W + H" rows={sections.fiveWplusH} />
        <Section heading="Response" rows={sections.response} />
        {photoCount > 0 && (
          <Text style={s.note}>
            {photoCount} photo{photoCount === 1 ? '' : 's'} attached — view in the Eaglewatch UIR record.
          </Text>
        )}
        <Text
          style={s.footer}
          fixed
          render={({ pageNumber, totalPages }) =>
            `Eaglewatch Security Services · UIR ${refLabel} · Page ${pageNumber} of ${totalPages}`
          }
        />
      </Page>
    </Document>
  )
}

export default UirPdf
