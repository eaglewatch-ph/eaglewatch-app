// lib/doc201/pdf/CompiledChase201Pdf.tsx
//
// The compiled chase list (`print-pack/pdf?layout=list`): ONE continuous table over every chosen guard, no cover index and no page break
// per store. Same letterhead, tiles, "Generated / Data as of" line, colour key and document matrix as the per-detachment sheets (it is the
// same ChaseListTable), but the name cell reads "Guard Name - Detachment" so a row still says which store it belongs to. Built for an SA's
// stores (an 18-page pack for one SA becomes a couple of pages); the page-per-store pack remains for tearing a page off per supervisor.
// Pure data-in / Document-out, like BulkChase201Pdf.

import { Document, Page } from '@react-pdf/renderer'
import {
  Letterhead, SheetTitle, ChaseStats, ChaseMetaLine, ChaseLegend, ChaseListTable, ChaseListEmpty, ChasePageFooter,
  type Detachment201PdfChaseRow, type Detachment201PdfCounts,
} from './Detachment201Pdf'
import { bulkStyles } from './BulkChase201Pdf'
import type { Doc201GridKey } from '@/lib/doc201/expiry'
import type { PaperSize } from './paper'
import { COMPILED_CHASE_TITLE, COMPILED_NAME_HEADER } from './chase-pdf-rows'


export interface CompiledChase201PdfData {
  generatedOn: string
  dataAsOfLabel: string | null
  scopeLabel: string | null
  paper: PaperSize
  docKeys: readonly Doc201GridKey[]
  /** The title line under the heading (e.g. "McDonalds · Marlon, Leonor"); null = the generic title only. */
  label: string | null
  /** Summed over every chosen detachment. */
  counts: Detachment201PdfCounts
  /** compileChasePdfRows output: one row per guard per store, "Name - Detachment" cells. */
  rows: Detachment201PdfChaseRow[]
}

export default function CompiledChase201Pdf({ data }: { data: CompiledChase201PdfData }) {
  const footerName = data.label ?? COMPILED_CHASE_TITLE
  return (
    <Document title={`${COMPILED_CHASE_TITLE}${data.label ? ` — ${data.label}` : ''}${data.scopeLabel ? ` — ${data.scopeLabel}` : ''}`}>
      <Page size={data.paper} style={bulkStyles.page}>
        <Letterhead />
        <SheetTitle title={COMPILED_CHASE_TITLE} siteName={data.label ?? ''} scopeLabel={data.scopeLabel} />
        <ChaseStats counts={data.counts} />
        <ChaseMetaLine generatedOn={data.generatedOn} dataAsOfLabel={data.dataAsOfLabel} />
        {data.rows.length > 0 && <ChaseLegend />}
        {data.rows.length === 0
          ? <ChaseListEmpty scoped={data.scopeLabel != null} />
          : <ChaseListTable rows={data.rows} docKeys={data.docKeys} nameHeader={COMPILED_NAME_HEADER} wholeWordNames />}
        <ChasePageFooter siteName={footerName} />
      </Page>
    </Document>
  )
}
