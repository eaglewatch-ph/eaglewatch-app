// lib/dashboard/export/pdf/SaPayrollStatsPdf.tsx
// SA Payroll Stats roll-up PDF — one row per SA for the selected period.
// SERVER-ONLY (react-pdf), rendered by the stats export-pdf route.

import { Document, Page, Text, View } from '@react-pdf/renderer'
import { Letterhead, pdfStyles } from './styles'

export type SaPayrollStatsPdfRow = {
  name: string
  /** Figure columns hold "—" (and idlePct null) for an SA whose hours could not be read. */
  duties: number | string
  worked: string      // preformatted "12h 20m"
  regular: string
  ot: string
  idle: string
  idlePct: number | null
  dayOffs: number | string
  coverups: string    // "2 · 24h" or "—"
  incomplete: number | string
  status: string
}

const COLS: Array<{ key: keyof SaPayrollStatsPdfRow; label: string; width: string; align?: 'left' | 'right' }> = [
  { key: 'name', label: 'Security Assistant', width: '19%', align: 'left' },
  { key: 'duties', label: 'Duties', width: '6%', align: 'right' },
  { key: 'worked', label: 'Worked', width: '9%', align: 'right' },
  { key: 'regular', label: 'Regular', width: '9%', align: 'right' },
  { key: 'ot', label: 'OT', width: '8%', align: 'right' },
  { key: 'idle', label: 'Idle', width: '9%', align: 'right' },
  { key: 'idlePct', label: 'Idle %', width: '6%', align: 'right' },
  { key: 'dayOffs', label: 'Day-offs', width: '7%', align: 'right' },
  { key: 'coverups', label: 'Cover-ups', width: '10%', align: 'right' },
  { key: 'incomplete', label: 'Incompl.', width: '7%', align: 'right' },
  { key: 'status', label: 'Status', width: '10%', align: 'left' },
]

export function SaPayrollStatsPdf({ rows, periodNote, generatedAt, totalsNote, warning }: {
  rows: SaPayrollStatsPdfRow[]
  periodNote: string
  generatedAt: string
  totalsNote: string
  /** Shown under the letterhead when part of the data could not be read. */
  warning?: string
}) {
  return (
    <Document>
      <Page size="A4" orientation="landscape" style={pdfStyles.page}>
        <Letterhead
          title="SA Payroll Stats — Duty Ledger Roll-up"
          meta={[
            { label: 'Period', value: periodNote },
            { label: 'Generated', value: generatedAt },
            { label: 'SAs', value: String(rows.length) },
            { label: 'Totals', value: totalsNote },
          ]}
        />
        {warning ? <Text style={{ color: '#b91c1c', fontSize: 9, marginBottom: 6 }}>{warning}</Text> : null}
        {rows.length === 0 ? (
          <Text style={pdfStyles.emptyText}>No Security Assistants found for this period.</Text>
        ) : (
          <View style={pdfStyles.table}>
            <View style={pdfStyles.tableHeaderRow}>
              {COLS.map((c) => (
                <Text
                  key={c.key}
                  // left-aligned Status sits right after right-aligned Incompl. —
                  // pad it so the two columns don't visually merge
                  style={[pdfStyles.th, { width: c.width, textAlign: c.align ?? 'left', ...(c.key === 'status' ? { paddingLeft: 8 } : {}) }]}
                >
                  {c.label}
                </Text>
              ))}
            </View>
            {rows.map((r, i) => (
              <View key={i} style={i % 2 === 1 ? pdfStyles.rowAlt : pdfStyles.tableRow}>
                {COLS.map((c) => (
                  <Text
                    key={c.key}
                    style={[pdfStyles.td, { width: c.width, textAlign: c.align ?? 'left', ...(c.key === 'status' ? { paddingLeft: 8 } : {}) }]}
                  >
                    {c.key === 'idlePct' ? (r.idlePct === null ? '—' : `${r.idlePct}%`) : String(r[c.key])}
                  </Text>
                ))}
              </View>
            ))}
          </View>
        )}
        <View style={pdfStyles.footer}>
          <Text style={pdfStyles.footerText}>Official — Internal Use Only · Idle is insight-only and never reduces payable hours</Text>
          <Text style={pdfStyles.footerText}>Eaglewatch Security Services</Text>
        </View>
      </Page>
    </Document>
  )
}
