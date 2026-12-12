// lib/doc201/pdf/BringOriginalsPdf.tsx
//
// Letterhead checklist "Hard copies to bring": per detachment, the guards whose paper originals HR still lacks, with the document, the
// due date and who set it, and a tick box + blank date to write on. Printed by the supervisor who walks the site (same sheet
// idea as Detachment201Pdf; it reuses that file's Letterhead and fonts). Pure data-in / Document-out, testable with renderToBuffer.
// One page-run per detachment, so a page torn out is one site's sheet.

import { Document, Page, Text, View, StyleSheet } from '@react-pdf/renderer'
import { Letterhead, PDF_PAGE_PADDING_X } from '@/lib/doc201/pdf/Detachment201Pdf'
import type { BringSheetDetachment } from '@/lib/doc201/bring-originals-sheet'
import type { PaperSize } from './paper'

export interface BringOriginalsPdfData {
  generatedOn: string
  paper: PaperSize
  /** Set when the checklist was narrowed by `?types=` ("Selected documents (…)"); null/absent = every document. */
  scopeLabel?: string | null
  detachments: BringSheetDetachment[]
}

const INK = '#0f172a', MUTED = '#475569', BORDER = '#cbd5e1', RED = '#b91c1c', AMBER = '#b45309', FILL = '#f1f5f9'

const styles = StyleSheet.create({
  page: { paddingTop: 36, paddingBottom: 36, paddingHorizontal: PDF_PAGE_PADDING_X, fontSize: 8, fontFamily: 'Arimo', color: INK },
  title: { fontSize: 13, fontWeight: 'bold', marginTop: 8 },
  subtitle: { fontSize: 8, color: MUTED, marginTop: 2, marginBottom: 8 },
  head: { flexDirection: 'row', backgroundColor: FILL, borderBottomWidth: 1, borderBottomColor: BORDER, paddingVertical: 3 },
  th: { fontSize: 7, fontWeight: 'bold', color: MUTED, textTransform: 'uppercase', paddingHorizontal: 3 },
  tr: { flexDirection: 'row', borderBottomWidth: 0.5, borderBottomColor: BORDER, paddingVertical: 4 },
  tick: { width: 24, alignItems: 'center' },
  box: { width: 9, height: 9, borderWidth: 1, borderColor: INK },
  name: { width: 150, paddingHorizontal: 3 },
  items: { flexGrow: 1, paddingHorizontal: 3 },
  date: { width: 56, paddingHorizontal: 3, justifyContent: 'flex-end' },
  rule: { borderBottomWidth: 0.75, borderBottomColor: INK, height: 9 },
  guard: { fontWeight: 'bold' },
  guardRole: { fontSize: 7, fontWeight: 'normal', color: MUTED },
  code: { fontSize: 7, color: MUTED },
  red: { color: RED, fontWeight: 'bold', marginBottom: 1 },
  amber: { color: AMBER, marginBottom: 1 },
  empty: { fontSize: 9, color: MUTED, marginTop: 12 },
  footer: { position: 'absolute', bottom: 18, left: 0, right: 0, textAlign: 'center', fontSize: 7, color: MUTED },
})

export default function BringOriginalsPdf({ data }: { data: BringOriginalsPdfData }) {
  const list = data.detachments
  return (
    <Document title="Hard copies to bring">
      {list.length === 0 && (
        <Page size={data.paper} style={styles.page}>
          <Letterhead />
          <Text style={styles.title}>Hard copies to bring</Text>
          <Text style={styles.subtitle}>Generated {data.generatedOn}{data.scopeLabel ? ` · ${data.scopeLabel}` : ''}</Text>
          <Text style={styles.empty}>No paper originals are outstanding.</Text>
        </Page>
      )}
      {list.map((d) => (
        <Page key={d.detachmentId ?? d.detachmentName} size={data.paper} style={styles.page}>
          <Letterhead />
          <Text style={styles.title}>Hard copies to bring — {d.detachmentName}</Text>
          <Text style={styles.subtitle}>
            Generated {data.generatedOn}{data.scopeLabel ? ` · ${data.scopeLabel}` : ''} · {d.counts.guards} guard{d.counts.guards === 1 ? '' : 's'} · {d.counts.documents} original{d.counts.documents === 1 ? '' : 's'}
            {d.counts.overdue > 0 ? ` · ${d.counts.overdue} overdue` : ''}{d.counts.unpromised > 0 ? ` · ${d.counts.unpromised} with no due date` : ''}
          </Text>
          <View style={styles.head} fixed>
            <Text style={[styles.th, { width: 24 }]}>Done</Text>
            <Text style={[styles.th, { width: 150 }]}>Guard</Text>
            <Text style={[styles.th, { flexGrow: 1 }]}>Original needed · due date</Text>
            <Text style={[styles.th, { width: 56 }]}>Date</Text>
          </View>
          {d.guards.map((g) => (
            <View key={g.employeeId} style={styles.tr} wrap={false}>
              <View style={styles.tick}><View style={styles.box} /></View>
              <View style={styles.name}>
                <Text style={styles.guard}>{g.name}{g.roleTag ? <Text style={styles.guardRole}>{` (${g.roleTag})`}</Text> : null}</Text>
                {g.guardCode && <Text style={styles.code}>{g.guardCode}</Text>}
              </View>
              <View style={styles.items}>
                {g.items.map((it, i) => <Text key={`${it.label}-${i}`} style={it.tone === 'red' ? styles.red : styles.amber}>{it.label} — {it.detail}</Text>)}
              </View>
              <View style={styles.date}><View style={styles.rule} /></View>
            </View>
          ))}
          <Text style={styles.footer} fixed render={({ pageNumber, totalPages }) => `Page ${pageNumber} of ${totalPages}`} />
        </Page>
      ))}
    </Document>
  )
}
