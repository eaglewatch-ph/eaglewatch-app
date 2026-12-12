// lib/dashboard/export/pdf/styles.tsx
// SHARED letterhead + table style kit for tabular admin PDF reports.
// Reused by BiometricViolationsPdf (Task 22), and future export PDFs (T23/T24).
//
// SERVER-ONLY — imports path + @react-pdf/renderer. Never import from client
// components. Only import from PDF Document files and nodejs route handlers.

import path from 'path'
import { StyleSheet, Image, View, Text } from '@react-pdf/renderer'

export const LOGO_PATH = path.join(process.cwd(), 'public', 'logo.png')

export const PDF_COLORS = {
  navy:        '#0b2545',
  ink:         '#0f172a',
  text:        '#1e293b',
  muted:       '#475569',
  faint:       '#64748b',
  faintest:    '#94a3b8',
  border:      '#cbd5e1',
  borderLt:    '#e2e8f0',
  rowAlt:      '#f8fafc',
  headerFill:  '#f1f5f9',
}

export const pdfStyles = StyleSheet.create({
  // ── Page ──────────────────────────────────────────────────────────────────
  page: {
    paddingTop: 24,
    paddingBottom: 24,
    paddingHorizontal: 28,
    fontSize: 9,
    fontFamily: 'Helvetica',
    color: PDF_COLORS.text,
  },

  // ── Letterhead ────────────────────────────────────────────────────────────
  letterhead: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
    paddingBottom: 6,
    borderBottomWidth: 1,
    borderBottomColor: PDF_COLORS.border,
    marginBottom: 4,
  },
  logo: { width: 52, height: 48 },
  agencyBlock: { flex: 1 },
  agencyName: {
    fontSize: 11,
    fontFamily: 'Helvetica-Bold',
    color: PDF_COLORS.navy,
    letterSpacing: 1.0,
  },
  agencyMeta: {
    fontSize: 7,
    color: PDF_COLORS.muted,
    marginTop: 2,
    lineHeight: 1.4,
  },
  doubleRule: {
    marginTop: 2,
    borderTopWidth: 1,
    borderTopColor: PDF_COLORS.navy,
  },

  // ── Report title ──────────────────────────────────────────────────────────
  title: {
    fontSize: 12,
    fontFamily: 'Helvetica-Bold',
    color: PDF_COLORS.navy,
    letterSpacing: 0.5,
    marginTop: 12,
    marginBottom: 6,
  },

  // ── Meta strip (Generated / Filter / etc.) ────────────────────────────────
  metaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 14,
    marginBottom: 10,
  },
  metaCol: { flexDirection: 'row', gap: 4, alignItems: 'center' },
  metaLabel: {
    fontSize: 7.5,
    fontFamily: 'Helvetica-Bold',
    color: PDF_COLORS.muted,
    textTransform: 'uppercase' as const,
    letterSpacing: 0.4,
  },
  metaValue: {
    fontSize: 7.5,
    color: PDF_COLORS.ink,
  },

  // ── Table ─────────────────────────────────────────────────────────────────
  table: { marginTop: 2 },
  tableHeaderRow: {
    flexDirection: 'row',
    backgroundColor: PDF_COLORS.headerFill,
    borderBottomWidth: 1.5,
    borderBottomColor: PDF_COLORS.navy,
    paddingVertical: 4,
    paddingHorizontal: 4,
  },
  tableRow: {
    flexDirection: 'row',
    paddingVertical: 3,
    paddingHorizontal: 4,
    borderBottomWidth: 0.5,
    borderBottomColor: PDF_COLORS.borderLt,
  },
  rowAlt: {
    flexDirection: 'row',
    paddingVertical: 3,
    paddingHorizontal: 4,
    borderBottomWidth: 0.5,
    borderBottomColor: PDF_COLORS.borderLt,
    backgroundColor: PDF_COLORS.rowAlt,
  },
  th: {
    fontSize: 7.5,
    fontFamily: 'Helvetica-Bold',
    color: PDF_COLORS.muted,
    textTransform: 'uppercase' as const,
    letterSpacing: 0.4,
  },
  td: {
    fontSize: 8,
    color: PDF_COLORS.ink,
  },

  // ── Empty state ───────────────────────────────────────────────────────────
  emptyText: {
    fontSize: 9,
    color: PDF_COLORS.muted,
    textAlign: 'center' as const,
    marginTop: 20,
  },

  // ── Footer ────────────────────────────────────────────────────────────────
  footer: {
    marginTop: 16,
    paddingTop: 4,
    borderTopWidth: 1,
    borderTopColor: PDF_COLORS.borderLt,
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  footerText: {
    fontSize: 7,
    color: PDF_COLORS.faint,
  },
})

// ── Letterhead component ────────────────────────────────────────────────────
// Renders the Eaglewatch logo + agency name + address lines + report title +
// an optional meta strip. All elements are @react-pdf/renderer primitives so
// the component is safe for use inside a <Page>.

export function Letterhead({
  title,
  meta,
}: {
  title: string
  meta?: { label: string; value: string }[]
}) {
  return (
    <View>
      {/* Agency header row */}
      <View style={pdfStyles.letterhead}>
        <Image src={LOGO_PATH} style={pdfStyles.logo} />
        <View style={pdfStyles.agencyBlock}>
          <Text style={pdfStyles.agencyName}>EAGLEWATCH SECURITY SERVICES</Text>
          <Text style={pdfStyles.agencyMeta}>
            Mezzanine Flr., Prosperity West Center, 92-A West Ave., Q.C.{'\n'}
            P.O. BOX 2076, Zip Code 1160 QC Central Post Office
          </Text>
          <Text style={pdfStyles.agencyMeta}>
            Tel. Nos.: 920-7181; 373-5881 to 86{'  '}·{'  '}Telefax: 373-0007; 371-3278
          </Text>
        </View>
      </View>
      <View style={pdfStyles.doubleRule} />

      {/* Report title */}
      <Text style={pdfStyles.title}>{title}</Text>

      {/* Optional meta strip */}
      {meta && meta.length > 0 && (
        <View style={pdfStyles.metaRow}>
          {meta.map((m, i) => (
            <View key={i} style={pdfStyles.metaCol}>
              <Text style={pdfStyles.metaLabel}>{m.label}:</Text>
              <Text style={pdfStyles.metaValue}>{m.value}</Text>
            </View>
          ))}
        </View>
      )}
    </View>
  )
}
