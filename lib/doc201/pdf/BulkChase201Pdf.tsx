// lib/doc201/pdf/BulkChase201Pdf.tsx
//
// Letterhead "chase pack" PDF covering EVERY detachment with expired or
// soon-expiring 201 documents — a cover page (letterhead + totals + ranked
// index) followed by one page-run per detachment reusing the single-
// detachment ChaseListTable. Pure data-in / Document-out (no Supabase) so it's
// directly testable with renderToBuffer.

import { Document, Page, Text, View, StyleSheet } from '@react-pdf/renderer'
import { chasePdfCountsLine } from '@/lib/doc201/chase-list'
import {
  Letterhead, ChaseListTable, ChaseListEmpty, ChaseLegend, ChaseStats, ChaseMetaLine, ChasePageFooter, PDF_PAGE_PADDING_X,
  type Detachment201PdfCounts, type Detachment201PdfChaseRow,
} from './Detachment201Pdf'
import type { Doc201GridKey } from '@/lib/doc201/expiry'
import { type PaperSize } from './paper'
import { splitPackDetachments, packScopeLine } from './pack-scope'

export interface BulkChaseDetachment {
  detachmentName: string
  counts: Detachment201PdfCounts
  /** One row per guard — the same list the single-detachment sheet prints,
   *  rendered by the same component. */
  rows: Detachment201PdfChaseRow[]
}

export interface BulkChase201PdfData {
  generatedOn: string
  /** Last-import date label, or null when no 201 list has been imported yet. */
  dataAsOfLabel: string | null
  /** Scope line when a ?types= filter is active (e.g. "Medical documents
   *  (APE, Chest PA)"), null for the full chase list. Rendered into title +
   *  subtitle so a filtered printout can't pass as the full picture. */
  scopeLabel: string | null
  /** Paper the operator chose — applied to the cover AND every body page, so a
   *  bundle can never change size mid-way. */
  paper: PaperSize
  /** Only sites with at least this many guards to chase get their own page-run.
   *  1 = every site (the default). Excluded sites still appear on the cover
   *  index — see lib/doc201/pdf/pack-scope.ts for why nothing is ever dropped. */
  minGuards: number
  /** The SELECTED grid documents (DOC201_GRID_KEYS order, never empty): one matrix column each on every site's page, the same on all of them
   *  so the pack never changes layout between pages. */
  docKeys: readonly Doc201GridKey[]
  detachments: BulkChaseDetachment[]
}

const COLORS = {
  ink: '#0f172a',
  text: '#1e293b',
  faint: '#64748b',
  borderLt: '#e2e8f0',
  headerFill: '#f1f5f9',
  red: '#b91c1c',
  amber: '#b45309',
}

/** Cover index column widths, exported so the test derives the name column's share from the real numbers. */
export const COVER_RANK_W = 24
export const COVER_NUM_W = 60
export const COVER_NUM_COLS = 4

/** Exported (not just module-private) so the test can read the APPLIED
 *  padding off the real style object — not a re-declared or aliased copy —
 *  and so a later re-hardcoded literal here fails that test instead of
 *  silently drifting from PDF_PAGE_PADDING_X. */
export const bulkStyles = StyleSheet.create({
  page: { paddingTop: 36, paddingBottom: 36, paddingHorizontal: PDF_PAGE_PADDING_X, fontSize: 8, fontFamily: 'Arimo', color: COLORS.text },
  titleWrap: { marginTop: 14, marginBottom: 4, alignItems: 'center' },
  title: { fontSize: 13, fontWeight: 'bold', color: COLORS.ink, textAlign: 'center' },
  subtitle: { fontSize: 8, color: COLORS.faint, textAlign: 'center', marginBottom: 12 },
  scopeNote: { fontSize: 8, color: COLORS.amber, textAlign: 'center', marginBottom: 12 },

  // Cover index table
  idxHead: { flexDirection: 'row', backgroundColor: COLORS.headerFill, borderBottomWidth: 1.5, borderBottomColor: COLORS.ink, paddingVertical: 3, paddingHorizontal: 3 },
  idxRow: { flexDirection: 'row', paddingVertical: 2.5, paddingHorizontal: 3, borderBottomWidth: 0.5, borderBottomColor: COLORS.borderLt },
  idxRank: { width: COVER_RANK_W, fontSize: 7.5 },
  idxName: { flex: 1, fontSize: 8 },
  idxNameMuted: { color: COLORS.faint },
  idxNum: { width: COVER_NUM_W, fontSize: 8, textAlign: 'right' },
  idxTh: { fontWeight: 'bold', fontSize: 7.5, textTransform: 'uppercase', letterSpacing: 0.3 },

  // Per-detachment header (slim — no letterhead repeat, saves ink/height)
  detHead: { fontSize: 13, fontWeight: 'bold', color: COLORS.ink, marginBottom: 4 },
})

export default function BulkChase201Pdf({ data }: { data: BulkChase201PdfData }) {
  const totals = data.detachments.reduce<Detachment201PdfCounts>(
    (t, d) => ({
      expiredDocs: t.expiredDocs + d.counts.expiredDocs,
      expiringDocs: t.expiringDocs + d.counts.expiringDocs,
      missingDocs: t.missingDocs + d.counts.missingDocs,
      expiredGuards: t.expiredGuards + d.counts.expiredGuards,
      missingGuards: t.missingGuards + d.counts.missingGuards,
      expiringGuards: t.expiringGuards + d.counts.expiringGuards,
      guards: t.guards + d.counts.guards,
    }),
    { expiredDocs: 0, expiringDocs: 0, missingDocs: 0, expiredGuards: 0, missingGuards: 0, expiringGuards: 0, guards: 0 },
  )
  // Totals above are computed over ALL detachments on purpose: the cover's
  // headline figure describes the whole estate, not the printed subset, so a
  // scoped pack still tells the operator the true size of the problem.
  const { printed } = splitPackDetachments(data.detachments, data.minGuards)
  const scopeLine = packScopeLine(printed.length, data.detachments.length, data.minGuards)
  const scopeClause = data.scopeLabel ? ` · ${data.scopeLabel}` : ''
  // PDF-only counts line: paper says "not filed" on every surface (the screen and the Excel keep "never filed").
  const subtitle = `${data.detachments.length} detachments${scopeClause} · ${chasePdfCountsLine(totals)}`

  return (
    <Document title={`201 File Compliance — Chase Pack${data.scopeLabel ? ` — ${data.scopeLabel}` : ''}`}>
      {/* Cover: letterhead + totals + ranked index. PORTRAIT, matching the body
          pages — a bundle that flips orientation between cover and body is
          worse than wasted margin. The index table is 24 (rank) + 60×4 (counts)
          = 264pt fixed, so the flexed Detachment column still gets 288pt of
          portrait's 552pt usable width — 612pt paper less this page's own
          padding (PDF_PAGE_PADDING_X, imported from Detachment201Pdf so this
          cover shares the body sheet's page box) on each side: long site
          names wrap onto a second line rather than clipping (rendered and
          eyeballed, not assumed). */}
      <Page size={data.paper} style={bulkStyles.page}>
        <Letterhead />
        <View style={bulkStyles.titleWrap}>
          <Text style={bulkStyles.title}>
            201 File Compliance — Chase Pack
            {data.scopeLabel ? ` — ${data.scopeLabel}` : ''}
          </Text>
          <ChaseMetaLine generatedOn={data.generatedOn} dataAsOfLabel={data.dataAsOfLabel} />
          <Text style={bulkStyles.subtitle}>{subtitle}</Text>
          {scopeLine && <Text style={bulkStyles.scopeNote}>{scopeLine}</Text>}
        </View>
        <View style={bulkStyles.idxHead} fixed>
          <Text style={[bulkStyles.idxRank, bulkStyles.idxTh]}>#</Text>
          <Text style={[bulkStyles.idxName, bulkStyles.idxTh]}>Detachment</Text>
          <Text style={[bulkStyles.idxNum, bulkStyles.idxTh]}>Gds expired</Text>
          <Text style={[bulkStyles.idxNum, bulkStyles.idxTh]}>Gds not filed</Text>
          <Text style={[bulkStyles.idxNum, bulkStyles.idxTh]}>Gds due ≤30d</Text>
          <Text style={[bulkStyles.idxNum, bulkStyles.idxTh]}>Guards to see</Text>
        </View>
        {data.detachments.map((d, i) => {
          const hasPage = d.counts.guards >= data.minGuards
          return (
            <View key={`${d.detachmentName}-${i}`} style={bulkStyles.idxRow} wrap={false}>
              <Text style={bulkStyles.idxRank}>{i + 1}</Text>
              <Text style={[bulkStyles.idxName, hasPage ? {} : bulkStyles.idxNameMuted]}>
                {d.detachmentName}{hasPage ? '' : ' — no page in this pack'}
              </Text>
              <Text style={[bulkStyles.idxNum, { color: COLORS.red, fontWeight: 'bold' }]}>{d.counts.expiredGuards}</Text>
              <Text style={[bulkStyles.idxNum, { color: COLORS.red }]}>{d.counts.missingGuards}</Text>
              <Text style={[bulkStyles.idxNum, { color: COLORS.amber }]}>{d.counts.expiringGuards}</Text>
              <Text style={bulkStyles.idxNum}>{d.counts.guards}</Text>
            </View>
          )
        })}
        {/* No footer on the cover: it is the pack's front sheet, not a site's page. */}
      </Page>

      {/* One page-run per detachment — rendered by the SAME ChaseListTable the
          single-detachment sheet uses, so a supervisor handed one page out of
          the pack reads exactly what they would have read on that site's own
          printout. Portrait to match the cover (see above).

          Each site deliberately STARTS A FRESH PAGE so a supervisor can tear
          off their own; that is a hard floor of one page per detachment on the
          pack's length, and it is the point, not an inefficiency to optimise
          away. With one row per guard, 244 of 256 sites now fit inside that
          floor's single page rather than spilling past it.

          Rendered from `printed`, not `data.detachments` — minGuards scopes
          which sites get a page here, but never which sites appear on the
          cover index above (that map stays over ALL of data.detachments). */}
      {printed.map(({ rank, detachment: d }, i) => (
        <Page key={`${d.detachmentName}-${i}`} size={data.paper} style={bulkStyles.page}>
          <Text style={bulkStyles.detHead}>{rank}. {d.detachmentName}</Text>
          <ChaseStats counts={d.counts} />
          {d.rows.length > 0 && <ChaseLegend align="left" />}

          {d.rows.length === 0 ? <ChaseListEmpty scoped={data.scopeLabel != null} /> : <ChaseListTable rows={d.rows} docKeys={data.docKeys} />}
          <ChasePageFooter siteName={d.detachmentName} />
        </Page>
      ))}
    </Document>
  )
}
