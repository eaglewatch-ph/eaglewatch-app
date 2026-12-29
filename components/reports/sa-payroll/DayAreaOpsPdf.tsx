// components/reports/sa-payroll/DayAreaOpsPdf.tsx
//
// A2 "Area Operation Daily Visitation Report" for one SA and one day (landscape A4): Name / Date / Shift / Cluster, one row per store
// (planned vs actual, IN, OUT, travel vs inside minutes, audit marks, guard, findings) with blank RM/MIC and guard signature cells,
// totals, signature lines for Area Ops and the Ops Manager note, and a "Reviewed by" footer.
import { Document, Page, Text, View, StyleSheet } from '@react-pdf/renderer'
import { CURRENT_ASSIGNMENT_NOTE } from '@/lib/sa-payroll/assigned-stores-note'
import type { DayPrintModel } from '@/lib/sa-payroll/day-print-model'

const s = StyleSheet.create({
  page: { paddingTop: 22, paddingBottom: 28, paddingHorizontal: 24, fontSize: 8, fontFamily: 'Helvetica', color: '#1a1a1a' },
  title: { fontSize: 12, fontWeight: 'bold', color: '#0b2545' },
  subtitle: { fontSize: 8, color: '#475569', marginBottom: 6 },
  meta: { flexDirection: 'row', gap: 18, borderTopWidth: 1.2, borderTopColor: '#0b2545', borderBottomWidth: 0.6, borderBottomColor: '#0b2545', paddingVertical: 5, marginBottom: 6 },
  metaItem: { flexDirection: 'row', gap: 4 },
  metaLabel: { fontSize: 7, color: '#64748b', textTransform: 'uppercase' },
  metaValue: { fontSize: 9, fontWeight: 'bold' },
  blank: { width: 90, borderBottomWidth: 0.6, borderBottomColor: '#111' },
  row: { flexDirection: 'row', borderBottomWidth: 0.4, borderBottomColor: '#94a3b8', minHeight: 20 },
  head: { backgroundColor: '#e2e8f0', borderTopWidth: 0.6, borderTopColor: '#475569', fontWeight: 'bold' },
  cell: { paddingVertical: 2, paddingHorizontal: 2, borderRightWidth: 0.4, borderRightColor: '#94a3b8' },
  totals: { marginTop: 8, flexDirection: 'row', flexWrap: 'wrap', columnGap: 16, rowGap: 3 },
  legend: { marginTop: 4, fontSize: 7, color: '#475569' },
  sigRow: { flexDirection: 'row', gap: 24, marginTop: 28 },
  sig: { flex: 1, borderTopWidth: 0.8, borderTopColor: '#111', paddingTop: 2, fontSize: 7, textAlign: 'center' },
  footer: { marginTop: 10, fontSize: 7, color: '#475569' },
})
const W = { store: 2.4, planned: 0.9, inout: 0.8, mins: 0.65, mark: 0.55, guard: 1.3, findings: 2.4, sign: 1 }

export function DayAreaOpsPdf({ data }: { data: DayPrintModel }) {
  const heads = ['Store', 'Planned', 'IN', 'OUT', 'Travel min', 'Inside min', ...data.checkLabels, 'Guard', 'Findings', 'RM/MIC sign', 'Guard sign']
  const widths = [W.store, W.planned, W.inout, W.inout, W.mins, W.mins, ...data.checkLabels.map(() => W.mark), W.guard, W.findings, W.sign, W.sign]
  return (
    <Document title={`A2 ${data.saName} ${data.workDate}`}>
      <Page size="A4" orientation="landscape" style={s.page}>
        <Text style={s.title}>AREA OPERATION DAILY VISITATION REPORT (A2)</Text>
        <Text style={s.subtitle}>Eagle Watch Security Services</Text>
        <View style={s.meta}>
          <View style={s.metaItem}><Text style={s.metaLabel}>Name</Text><Text style={s.metaValue}>{data.saName}</Text></View>
          <View style={s.metaItem}><Text style={s.metaLabel}>Date</Text><Text style={s.metaValue}>{data.workDate} ({data.weekday})</Text></View>
          <View style={s.metaItem}><Text style={s.metaLabel}>Shift</Text><View style={s.blank} /></View>
          <View style={s.metaItem}><Text style={s.metaLabel}>Cluster</Text><View style={s.blank} /></View>
        </View>

        {/* `fixed` so the header repeats on page 2 when many stores are assigned. */}
        <View style={[s.row, s.head]} fixed>
          {heads.map((h, i) => <Text key={h} style={[s.cell, { flex: widths[i] }]}>{h}</Text>)}
        </View>
        {data.rows.map((r, idx) => {
          const cells = [r.store, r.planned, r.arrived, r.departed, r.travel, r.inside, ...r.marks, r.guard, r.findings, '', '']
          return (
            <View key={idx} style={s.row} wrap={false}>
              {cells.map((c, i) => <Text key={i} style={[s.cell, { flex: widths[i] }]}>{c}</Text>)}
            </View>
          )
        })}

        <Text style={s.legend}>C = Compliant · V = Violation · number = rating</Text>
        <Text style={s.legend}>Planned: {CURRENT_ASSIGNMENT_NOTE}</Text>

        <View style={s.totals}>
          <Text>Stores visited: {data.totals.storesVisited}</Text>
          <Text>Inspections: {data.totals.inspections}</Text>
          <Text>Minutes per branch:</Text>
          {data.totals.minutesByBranch.map((b) => <Text key={b.storeId ?? 'unknown'}>{b.name}: {b.mins} min ({b.visits} {b.visits === 1 ? 'visit' : 'visits'})</Text>)}
          <Text>By source (extra information):</Text>
          {data.totals.minutesBySource.map((m) => <Text key={m.label}>{m.label}: {m.mins} min</Text>)}
        </View>

        <View style={s.sigRow}>
          <Text style={s.sig}>Area Operations (signature over printed name)</Text>
          <Text style={s.sig}>Operations Manager note / signature</Text>
        </View>

        <Text style={s.footer}>
          {data.reviewers === null
            ? 'Reviewer record unavailable'
            : data.reviewers.length === 0
              ? 'Not yet reviewed'
              : `Reviewed by ${data.reviewers.map((r) => `${r.name} · ${r.time}`).join('; ')}`}
        </Text>
      </Page>
    </Document>
  )
}
