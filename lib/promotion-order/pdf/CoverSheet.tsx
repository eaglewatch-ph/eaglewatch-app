// The page on top of a pack: what changed on each order, and the allowance total before and after.
import { Page, StyleSheet, Text, View } from '@react-pdf/renderer'
import { amountText } from '../amount'
import { changeText } from '../change-text'
import type { SavedOrder } from '../types'
import './fonts'

export interface CoverData {
  /** Commander(s) and date, as one line. */
  subtitle: string
  rows: { number: string; sites: string; changes: string[]; allowance: string }[]
}

export function coverData(orders: readonly SavedOrder[]): CoverData {
  const commanders = [...new Set(orders.flatMap((o) =>
    o.sites.flatMap((s) => s.lines.filter((l) => l.position === 'Detachment Commander').map((l) => l.name))))]
  const dates = [...new Set(orders.flatMap((o) => (o.header ? [o.header.dateText] : [])))]
  return {
    subtitle: [commanders.join('; '), dates.join(', '), `${orders.length} ${orders.length === 1 ? 'order' : 'orders'}`].filter(Boolean).join(' · '),
    rows: orders.map((o) => {
      const people = new Set(o.sites.flatMap((s) => s.lines.map((l) => l.employeeId ?? l.name))).size
      return {
        number: o.number ?? '',
        sites: o.header?.siteNames.join(', ') ?? o.sites.map((s) => s.name).join(', '),
        changes: o.changes === null
          ? [`First order, ${people} ${people === 1 ? 'person' : 'people'}`]
          : o.changes.length === 0 ? ['No change'] : o.changes.map(changeText),
        allowance: o.allowanceBefore === null ? amountText(o.allowanceAfter) : `was ${amountText(o.allowanceBefore)}, now ${amountText(o.allowanceAfter)}`,
      }
    }),
  }
}

const styles = StyleSheet.create({
  page: { padding: 36, fontSize: 10, fontFamily: 'Arimo', color: '#1e293b' },
  title: { fontSize: 14, fontWeight: 'bold' },
  subtitle: { marginTop: 4, marginBottom: 16, color: '#475569' },
  head: { flexDirection: 'row', borderBottomWidth: 1.5, borderBottomColor: '#0f172a', paddingBottom: 4, fontWeight: 'bold' },
  row: { flexDirection: 'row', borderBottomWidth: 1, borderBottomColor: '#cbd5e1', paddingVertical: 6 },
  order: { width: '30%', paddingRight: 8 },
  changes: { width: '48%', paddingRight: 8 },
  allowance: { width: '22%', textAlign: 'right' },
  number: { fontWeight: 'bold' },
})

export default function CoverSheet({ data }: { data: CoverData }) {
  return (
    <Page size="A4" style={styles.page}>
      <Text style={styles.title}>PROMOTION ORDERS FOR SIGNATURE</Text>
      <Text style={styles.subtitle}>{data.subtitle}</Text>
      <View style={styles.head}>
        <Text style={styles.order}>Order</Text>
        <Text style={styles.changes}>What changed</Text>
        <Text style={styles.allowance}>Allowance</Text>
      </View>
      {data.rows.map((r) => (
        <View key={r.number} style={styles.row}>
          <View style={styles.order}>
            <Text style={styles.number}>{r.number}</Text>
            <Text>{r.sites}</Text>
          </View>
          <View style={styles.changes}>{r.changes.map((c, i) => <Text key={i}>{c}</Text>)}</View>
          <Text style={styles.allowance}>{r.allowance}</Text>
        </View>
      ))}
    </Page>
  )
}
