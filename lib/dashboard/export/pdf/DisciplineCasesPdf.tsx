// lib/dashboard/export/pdf/DisciplineCasesPdf.tsx
// Branded discipline cases PDF report.
// Rendered server-side by the nodejs route handler at:
//   app/dashboard/admin/discipline-cases/export-pdf/route.tsx
//
// SERVER-ONLY — uses @react-pdf/renderer + the shared styles module.
// Uses `import type` for DisciplineExportRow to avoid pulling server-only code into the
// PDF document module.

import { Document, Page, View, Text } from '@react-pdf/renderer'
import type { DisciplineExportRow } from '@/app/dashboard/admin/discipline-cases/export-loader'
import { pdfStyles, Letterhead } from './styles'

// Column flex widths (proportional). Sum = 100%.
const COL = {
  type:                    '8%',
  guard:                   '15%',
  guard_code:              '8%',
  detachment:              '15%',
  deviation_or_violations: '13%',
  source_or_status:        '10%',
  blotter:                 '8%',
  guard_explanation:       '7%',
  filed_date:              '8%',
  filed_by:                '8%',
}

export function DisciplineCasesPdf({
  rows,
  generatedAt,
  filterNote,
}: {
  rows: DisciplineExportRow[]
  generatedAt: string
  filterNote?: string
}) {
  const meta: { label: string; value: string }[] = [
    { label: 'Generated', value: generatedAt },
    ...(filterNote ? [{ label: 'Filter', value: filterNote }] : []),
    { label: 'Total Rows', value: String(rows.length) },
  ]

  return (
    <Document>
      <Page size="A4" style={pdfStyles.page} orientation="landscape">
        {/* Letterhead + title + meta */}
        <Letterhead title="Discipline Cases Report" meta={meta} />

        {/* Table */}
        {rows.length === 0 ? (
          <Text style={pdfStyles.emptyText}>
            No discipline cases for the selected filter.
          </Text>
        ) : (
          <View style={pdfStyles.table}>
            {/* Header row */}
            <View style={pdfStyles.tableHeaderRow}>
              <Text style={[pdfStyles.th, { width: COL.type }]}>Type</Text>
              <Text style={[pdfStyles.th, { width: COL.guard }]}>Guard</Text>
              <Text style={[pdfStyles.th, { width: COL.guard_code }]}>Guard Code</Text>
              <Text style={[pdfStyles.th, { width: COL.detachment }]}>Detachment</Text>
              <Text style={[pdfStyles.th, { width: COL.deviation_or_violations }]}>Deviation / Violations</Text>
              <Text style={[pdfStyles.th, { width: COL.source_or_status }]}>Source / Status</Text>
              <Text style={[pdfStyles.th, { width: COL.blotter }]}>Blotter</Text>
              <Text style={[pdfStyles.th, { width: COL.guard_explanation }]}>Guard Expl.</Text>
              <Text style={[pdfStyles.th, { width: COL.filed_date }]}>Filed</Text>
              <Text style={[pdfStyles.th, { width: COL.filed_by }]}>Filed By</Text>
            </View>

            {/* Data rows with zebra striping */}
            {rows.map((row, i) => (
              <View key={i} style={i % 2 === 1 ? pdfStyles.rowAlt : pdfStyles.tableRow}>
                <Text style={[pdfStyles.td, { width: COL.type }]}>{row.type}</Text>
                <Text style={[pdfStyles.td, { width: COL.guard }]}>{row.guard}</Text>
                <Text style={[pdfStyles.td, { width: COL.guard_code }]}>{row.guard_code}</Text>
                <Text style={[pdfStyles.td, { width: COL.detachment }]}>{row.detachment}</Text>
                <Text style={[pdfStyles.td, { width: COL.deviation_or_violations }]}>{row.deviation_or_violations}</Text>
                <Text style={[pdfStyles.td, { width: COL.source_or_status }]}>{row.source_or_status}</Text>
                <Text style={[pdfStyles.td, { width: COL.blotter }]}>{row.blotter}</Text>
                {/* Raw storage URLs don't render usefully in a printed PDF — show a
                    compact "On file" / "—" presence flag instead (the CSV carries the URL). */}
                <Text style={[pdfStyles.td, { width: COL.guard_explanation }]}>{row.guard_explanation ? 'On file' : '—'}</Text>
                <Text style={[pdfStyles.td, { width: COL.filed_date }]}>{row.filed_date}</Text>
                <Text style={[pdfStyles.td, { width: COL.filed_by }]}>{row.filed_by}</Text>
              </View>
            ))}
          </View>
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
