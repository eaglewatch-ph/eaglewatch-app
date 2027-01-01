// lib/augmentation/pdf/AugmentationEvidencePdf.tsx
//
// PR5c Task 5c-6: client-facing evidence pack for a completed/approved
// augmentation report — letterhead + report facts + a DTR-verified days
// table + photo evidence. Rendered server-side by the nodejs route handler
// at app/dashboard/admin/clients/idof/augmentation/[id]/export-pdf/route.tsx.
//
// SERVER-ONLY — uses @react-pdf/renderer + the shared dashboard-export PDF
// kit (lib/dashboard/export/pdf/styles.tsx). All DB reads and photo
// flattening (raw Supabase storage URLs → white-flattened JPEG data URLs,
// see lib/ddo/pdf/images.ts) happen in the ROUTE — this component only
// takes a plain, JSON-serializable props object.
//
// No ₱ glyph is printed here, so no Arimo Font.register is needed (see the
// eaglewatch-pdf-rendering skill — only lib/promotion-order/pdf/PromotionOrderSheetV1.tsx
// needs that, for its manhour-cost line).

import { Document, Page, View, Text, Image, StyleSheet } from '@react-pdf/renderer'
import { pdfStyles, Letterhead, PDF_COLORS } from '@/lib/dashboard/export/pdf/styles'
import { fmtDate, fmtDateRangeParts } from '@/lib/movements/format'
import type { CloseoutComparison } from '@/lib/augmentation/closeout'

// ── Local styles (facts grid + DTR table + photo grid) ──────────────────────
const s = StyleSheet.create({
  factsGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginTop: 4,
    marginBottom: 10,
  },
  factCol: {
    width: '33%',
    paddingRight: 8,
    marginBottom: 8,
  },
  factColWide: {
    width: '100%',
    marginBottom: 8,
  },
  factLabel: {
    fontSize: 7.5,
    fontFamily: 'Helvetica-Bold',
    color: PDF_COLORS.muted,
    textTransform: 'uppercase' as const,
    letterSpacing: 0.4,
  },
  factValue: {
    fontSize: 9,
    color: PDF_COLORS.ink,
    marginTop: 2,
  },
  sectionTitle: {
    fontSize: 10,
    fontFamily: 'Helvetica-Bold',
    color: PDF_COLORS.navy,
    marginTop: 8,
    marginBottom: 4,
  },
  summaryLine: {
    fontSize: 9,
    color: PDF_COLORS.ink,
    marginBottom: 6,
  },
  matchedText: { color: '#047857' }, // emerald-700
  missedText: { color: '#b91c1c' }, // red-700
  partialText: { color: '#b45309' }, // amber-700 — short hours, real but incomplete evidence
  extraText: { color: '#b45309' }, // amber-700
  reductionNote: {
    fontSize: 9,
    color: PDF_COLORS.muted,
    padding: 8,
    borderWidth: 1,
    borderColor: PDF_COLORS.borderLt,
    borderRadius: 2,
    marginTop: 4,
    marginBottom: 10,
  },
  photoGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginTop: 6,
    gap: 8,
  },
  photo: {
    width: 150,
    height: 150,
    objectFit: 'cover',
    borderWidth: 1,
    borderColor: PDF_COLORS.borderLt,
  },
})

const COL = {
  date: '25%',
  status: '75%',
}

export type AugmentationEvidencePdfFacts = {
  reportId: string
  reportKind: 'augmentation' | 'temporary_reduction'
  detachmentName: string | null
  guardName: string | null
  coveredGuardName: string | null
  guardsCount: number
  reportDate: string
  endDate: string | null
  shift: 'day' | 'night'
  hours: number | null
  reason: string
  reviewStatus: string
  /** Tenant / JRF (20260925100000) — both optional; rendered as "—" when
   *  absent (decision 1), never flagged as missing. */
  tenantName: string | null
  jrfSignedOn: string | null
}

export type AugmentationEvidencePdfProps = {
  facts: AugmentationEvidencePdfFacts
  isReduction: boolean
  comparison: CloseoutComparison | null
  generatedAt: string
  /** Pre-resolved, white-flattened JPEG data URLs (see lib/ddo/pdf/images.ts).
   *  Any photo that failed to resolve is already filtered out by the caller. */
  photos: string[]
}

function shiftLabel(shift: 'day' | 'night'): string {
  return shift === 'day' ? 'Day (DS)' : 'Night (NS)'
}

function Fact({ label, value, wide }: { label: string; value: string; wide?: boolean }) {
  return (
    <View style={wide ? s.factColWide : s.factCol}>
      <Text style={s.factLabel}>{label}</Text>
      <Text style={s.factValue}>{value}</Text>
    </View>
  )
}

export function AugmentationEvidencePdf({
  facts,
  isReduction,
  comparison,
  generatedAt,
  photos,
}: AugmentationEvidencePdfProps) {
  const { dateRange, dayLabel } = fmtDateRangeParts(facts.reportDate, facts.endDate)
  const rangeValue = dayLabel ? `${dateRange} (${dayLabel})` : dateRange

  const meta = [
    { label: 'Generated', value: generatedAt },
    { label: 'Status', value: facts.reviewStatus },
  ]

  // Union of planned days in chronological order, annotated matched / partial
  // (short hours, real evidence) / missed — built from the comparison sets
  // (all three are disjoint subsets of plannedDays; a partial day is never
  // also in matched or missed).
  const dtrRows: { date: string; verdict: 'matched' | 'partial' | 'missed'; shortLabel?: string }[] = comparison
    ? [
        ...comparison.matched.map((d) => ({ date: d, verdict: 'matched' as const })),
        ...comparison.partial.map((p) => ({
          date: p.date,
          verdict: 'partial' as const,
          shortLabel: `${p.renderedHours}h / ${p.plannedHours}h`,
        })),
        ...comparison.missed.map((d) => ({ date: d, verdict: 'missed' as const })),
      ].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    : []

  return (
    <Document>
      <Page size="A4" style={pdfStyles.page}>
        <Letterhead title="Augmentation Report — Evidence Pack" meta={meta} />

        {/* ── Report facts ─────────────────────────────────────────────── */}
        <Text style={s.sectionTitle}>Report Details</Text>
        <View style={s.factsGrid}>
          <Fact label="Site" value={facts.detachmentName ?? '—'} />
          <Fact label="Kind" value={facts.reportKind === 'augmentation' ? 'Augmentation' : 'Temporary Reduction'} />
          <Fact label="Shift" value={shiftLabel(facts.shift)} />

          <Fact
            label="Augmenting Guard"
            value={facts.guardName ?? (facts.guardsCount > 1 ? `— (${facts.guardsCount} guards)` : '—')}
          />
          <Fact
            label="Covered Guard"
            value={facts.coveredGuardName ?? (facts.reportKind === 'augmentation' ? '(unmanned post)' : '—')}
          />
          <Fact label="Hours / day" value={facts.hours != null ? `${facts.hours}h` : '—'} />

          <Fact label="Date Range" value={rangeValue} />
          <Fact label="Tenant" value={facts.tenantName ?? '—'} />
          <Fact label="JRF Signed" value={facts.jrfSignedOn ? fmtDate(facts.jrfSignedOn) : '—'} />

          <Fact label="Reason" value={facts.reason} wide />
        </View>

        {/* ── DTR-verified days ────────────────────────────────────────── */}
        {isReduction ? (
          <>
            <Text style={s.sectionTitle}>Attendance Verification</Text>
            <Text style={s.reductionNote}>
              Planned reduction — no attendance to verify. This report covers a planned absence
              (post coverage was reduced), so there is no augmenting guard attendance to reconcile
              against DTR for this date range.
            </Text>
          </>
        ) : (
          <>
            <Text style={s.sectionTitle}>DTR-Verified Days</Text>
            {comparison && (
              <Text style={s.summaryLine}>
                {comparison.matchedCount} of {comparison.plannedCount} planned days matched against DTR
                {comparison.extra.length > 0 ? ` — ${comparison.extra.length} extra day(s) beyond plan` : ''}
              </Text>
            )}

            {dtrRows.length === 0 ? (
              <Text style={pdfStyles.emptyText}>No planned days in range.</Text>
            ) : (
              <View style={pdfStyles.table}>
                <View style={pdfStyles.tableHeaderRow}>
                  <Text style={[pdfStyles.th, { width: COL.date }]}>Date</Text>
                  <Text style={[pdfStyles.th, { width: COL.status }]}>Status</Text>
                </View>
                {dtrRows.map((row, i) => (
                  <View key={row.date} style={i % 2 === 1 ? pdfStyles.rowAlt : pdfStyles.tableRow}>
                    <Text style={[pdfStyles.td, { width: COL.date }]}>{fmtDate(row.date)}</Text>
                    <Text
                      style={[
                        pdfStyles.td,
                        row.verdict === 'matched'
                          ? s.matchedText
                          : row.verdict === 'partial'
                            ? s.partialText
                            : s.missedText,
                        { width: COL.status },
                      ]}
                    >
                      {row.verdict === 'matched'
                        ? 'Matched (present in DTR)'
                        : row.verdict === 'partial'
                          ? `Short hours (${row.shortLabel})`
                          : 'Missed (not found in DTR)'}
                    </Text>
                  </View>
                ))}
              </View>
            )}

            {comparison && comparison.partial.length > 0 && (
              <Text style={[s.summaryLine, s.partialText, { marginTop: 6 }]}>
                Short hours: {comparison.partial.map((p) => `${fmtDate(p.date)} (${p.renderedHours}h / ${p.plannedHours}h)`).join(', ')}
              </Text>
            )}

            {comparison && comparison.extra.length > 0 && (
              <Text style={[s.summaryLine, s.extraText, { marginTop: 6 }]}>
                Extra DTR days beyond plan: {comparison.extra.map((d) => fmtDate(d)).join(', ')}
              </Text>
            )}
          </>
        )}

        {/* ── Photo evidence ───────────────────────────────────────────── */}
        {photos.length > 0 && (
          <>
            <Text style={s.sectionTitle}>Photo Evidence</Text>
            <View style={s.photoGrid}>
              {photos.map((src, i) => (
                <Image key={i} src={src} style={s.photo} />
              ))}
            </View>
          </>
        )}

        {/* Footer */}
        <View style={pdfStyles.footer}>
          <Text style={pdfStyles.footerText}>Official — Internal Use Only</Text>
          <Text style={pdfStyles.footerText}>Eaglewatch Security Services</Text>
        </View>
      </Page>
    </Document>
  )
}
