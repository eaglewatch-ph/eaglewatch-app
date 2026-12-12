// lib/doc201/pdf/HardCopies201Pdf.tsx
//
// The Hard copies pack: the paper twin of the Overview "Hard copies outstanding" card. Per site, a letterhead sheet with the card's own
// numbers as tiles and a guard x document grid of the ORIGINALS HR still lacks for documents that are on file and not expired
// ("bring orig." + "due 20 Nov" / "past due" / "w/ supervisor"). The compliance pack (Detachment201Pdf / BulkChase201Pdf) lists expired
// documents only (owner 2026-11-12); originals live here.
//
// It reuses the compliance sheets' parts rather than drawing its own: letterhead, stat tiles, the grid table (fixed repeating head, a row
// never torn across a page, alternating shade, sign-off with the last row), the "site name + Page n of N" footer and, for the bulk pack,
// the cover index of BulkChase201Pdf. Pure data-in / Document-out (no Supabase) so it is testable with renderToBuffer.

import { Document, Page, Text, View } from '@react-pdf/renderer'
import {
  Letterhead, SheetTitle, StatTiles, LegendLine, ChaseMetaLine, ChaseGridTable, ChaseListEmpty, ChasePageFooter, COLORS,
  type ChaseGridRow,
} from './Detachment201Pdf'
import { bulkStyles } from './BulkChase201Pdf'
import { COMPILED_NAME_HEADER } from './chase-pdf-rows'
import type { Doc201GridKey } from '@/lib/doc201/expiry'
import type { PaperSize } from './paper'
import { hardCopyCompiledGridRows, hardCopyEmptyText, hardCopyGridRows, hardCopyNothingTag, hardCopyTotals, type HardCopyCounts, type HardCopySite } from '@/lib/doc201/hard-copies-rows'

export interface HardCopies201PdfData {
  generatedOn: string
  /** Scope line when a ?types= filter is active, null for every document. Rendered under the title so a filtered printout cannot pass as the full picture. */
  scopeLabel: string | null
  paper: PaperSize
  /** The SELECTED grid documents (DOC201_GRID_KEYS order, never empty): one column each, the same on every site's page. */
  docKeys: readonly Doc201GridKey[]
  site: HardCopySite
}

export interface HardCopiesPack201PdfData extends Omit<HardCopies201PdfData, 'site'> {
  /** Cover order = page order (most owed first). A site that owes nothing still has its cover line and an empty page. */
  sites: readonly HardCopySite[]
}

const TITLE = '201 Hard Copies Outstanding'

/** The card's tiles. Colour carries urgency: past due red, owed / due set amber, a quiet zero grey. */
export function HardCopyTiles({ counts }: { counts: HardCopyCounts }) {
  const tone = (n: number, color: string) => (n > 0 ? color : COLORS.faint)
  return (
    <StatTiles
      boxes={[
        { n: counts.guards, label: 'Guards', color: COLORS.ink },
        { n: counts.owed, label: 'Originals owed', color: tone(counts.owed, COLORS.ink) },
        { n: counts.dueDateSet, label: 'Due date set', color: tone(counts.dueDateSet, COLORS.amber) },
        { n: counts.pastDue, label: 'Past due date', color: tone(counts.pastDue, COLORS.red) },
        { n: counts.withSupervisor, label: 'With supervisor', color: tone(counts.withSupervisor, COLORS.ink) },
      ]}
    />
  )
}

/** The colour key under a site's header. */
export function HardCopyLegend({ align = 'center' }: { align?: 'center' | 'left' }) {
  return (
    <LegendLine
      align={align}
      parts={[
        'Originals HR still lacks for documents on file (not expired) · ',
        { text: 'Red', tone: 'red' }, ' = past its due date · ',
        { text: 'Amber', tone: 'amber' }, ' = owed, with its due date if one was set · w/ supervisor = a supervisor holds it, deliver to HR (its hand-over date under it, if set) · ',
        'Due date set includes past due · blank = nothing owed',
      ]}
    />
  )
}

/** One site's grid, or the empty state (which keeps the sign-off: the supervisor still attests they checked). */
function SiteBody({ site, docKeys, scoped }: { site: HardCopySite; docKeys: readonly Doc201GridKey[]; scoped: boolean }) {
  if (site.rows.length === 0) return <ChaseListEmpty scoped={scoped} message={hardCopyEmptyText(scoped)} />
  const rows: ChaseGridRow[] = hardCopyGridRows(site, docKeys)
  return <ChaseGridTable rows={rows} docKeys={docKeys} tallyHeader="Owed" />
}

export default function HardCopies201Pdf({ data }: { data: HardCopies201PdfData }) {
  const { site } = data
  return (
    <Document title={`${TITLE} — ${site.detachmentName}${data.scopeLabel ? ` — ${data.scopeLabel}` : ''}`}>
      <Page size={data.paper} style={bulkStyles.page}>
        <Letterhead />
        <SheetTitle title={TITLE} siteName={site.detachmentName} scopeLabel={data.scopeLabel} />
        <HardCopyTiles counts={site.counts} />
        <ChaseMetaLine generatedOn={data.generatedOn} dataAsOfLabel={null} />
        {site.rows.length > 0 && <HardCopyLegend />}
        <SiteBody site={site} docKeys={data.docKeys} scoped={data.scopeLabel != null} />
        <ChasePageFooter siteName={site.detachmentName} />
      </Page>
    </Document>
  )
}

export interface HardCopiesList201PdfData extends HardCopiesPack201PdfData {
  /** The title line under the heading (e.g. "McDonalds · Marlon, Leonor"); null = the generic title only. */
  label: string | null
}

/** The compiled Hard copies list (`?layout=list`): ONE continuous table over every chosen site, no cover index and no page break per site, the name cell
 *  "Guard Name - Detachment". Same letterhead, tiles (summed over the sites), colour key and document grid as the per-site sheets. */
export function HardCopiesList201Pdf({ data }: { data: HardCopiesList201PdfData }) {
  const rows = hardCopyCompiledGridRows(data.sites, data.docKeys)
  const scoped = data.scopeLabel != null
  return (
    <Document title={`${TITLE} — List${data.label ? ` — ${data.label}` : ''}${data.scopeLabel ? ` — ${data.scopeLabel}` : ''}`}>
      <Page size={data.paper} style={bulkStyles.page}>
        <Letterhead />
        <SheetTitle title={TITLE} siteName={data.label ?? ''} scopeLabel={data.scopeLabel} />
        <HardCopyTiles counts={hardCopyTotals(data.sites)} />
        <ChaseMetaLine generatedOn={data.generatedOn} dataAsOfLabel={null} />
        {rows.length > 0 && <HardCopyLegend />}
        {rows.length === 0
          ? <ChaseListEmpty scoped={scoped} message={hardCopyEmptyText(scoped)} />
          : <ChaseGridTable rows={rows} docKeys={data.docKeys} tallyHeader="Owed" nameHeader={COMPILED_NAME_HEADER} wholeWordNames />}
        <ChasePageFooter siteName={data.label ?? TITLE} />
      </Page>
    </Document>
  )
}

/** Cover index column widths: five counts after the rank and the site name (flexed). */
export const HC_COVER_NUM_W = 70
const COVER_COLS: ReadonlyArray<{ label: string; value: (c: HardCopyCounts) => number; color?: string }> = [
  { label: 'Owed', value: (c) => c.owed },
  { label: 'Due date set', value: (c) => c.dueDateSet, color: COLORS.amber },
  { label: 'Past due', value: (c) => c.pastDue, color: COLORS.red },
  { label: 'With sup.', value: (c) => c.withSupervisor },
  { label: 'Guards', value: (c) => c.guards },
]

/** The bulk pack: a cover (letterhead, totals, ranked index, an "All detachments" row like the card's) then one page-run per site, each
 *  starting a fresh page so a supervisor can tear off their own. Every site is listed and printed; there is no min-guards scoping here. */
export function HardCopiesPack201Pdf({ data }: { data: HardCopiesPack201PdfData }) {
  const totals = hardCopyTotals(data.sites)
  const scopeClause = data.scopeLabel ? ` · ${data.scopeLabel}` : ''
  const subtitle = `${data.sites.length} detachment${data.sites.length === 1 ? '' : 's'}${scopeClause} · ${totals.guards} guard${totals.guards === 1 ? '' : 's'} · ${totals.owed} original${totals.owed === 1 ? '' : 's'} owed · ${totals.pastDue} past due date`
  const num = [bulkStyles.idxNum, { width: HC_COVER_NUM_W }]
  return (
    <Document title={`${TITLE} — Pack${data.scopeLabel ? ` — ${data.scopeLabel}` : ''}`}>
      <Page size={data.paper} style={bulkStyles.page}>
        <Letterhead />
        <View style={bulkStyles.titleWrap}>
          <Text style={bulkStyles.title}>{TITLE} — Pack</Text>
          <ChaseMetaLine generatedOn={data.generatedOn} dataAsOfLabel={null} />
          <Text style={bulkStyles.subtitle}>{subtitle}</Text>
          {data.scopeLabel && <Text style={bulkStyles.scopeNote}>{data.scopeLabel}</Text>}
        </View>
        <View style={bulkStyles.idxHead} fixed>
          <Text style={[bulkStyles.idxRank, bulkStyles.idxTh]}>#</Text>
          <Text style={[bulkStyles.idxName, bulkStyles.idxTh]}>Detachment</Text>
          {COVER_COLS.map((c) => <Text key={c.label} style={[...num, bulkStyles.idxTh]}>{c.label}</Text>)}
        </View>
        {data.sites.length === 0 && <Text style={[bulkStyles.idxRow, bulkStyles.idxNameMuted]}>{hardCopyEmptyText(data.scopeLabel != null)}</Text>}
        {data.sites.map((s, i) => (
          <View key={`${s.detachmentId ?? s.detachmentName}-${i}`} style={bulkStyles.idxRow} wrap={false}>
            <Text style={bulkStyles.idxRank}>{i + 1}</Text>
            <Text style={[bulkStyles.idxName, s.counts.owed === 0 ? bulkStyles.idxNameMuted : {}]}>{s.detachmentName}{s.counts.owed === 0 ? hardCopyNothingTag(data.scopeLabel != null) : ''}</Text>
            {COVER_COLS.map((c) => <Text key={c.label} style={[...num, c.color && c.value(s.counts) > 0 ? { color: c.color } : {}]}>{c.value(s.counts)}</Text>)}
          </View>
        ))}
        {data.sites.length > 1 && (
          <View style={[bulkStyles.idxRow, { borderTopWidth: 1.5, borderTopColor: COLORS.ink }]} wrap={false}>
            <Text style={bulkStyles.idxRank} />
            <Text style={[bulkStyles.idxName, { fontWeight: 'bold' }]}>All detachments</Text>
            {COVER_COLS.map((c) => <Text key={c.label} style={[...num, { fontWeight: 'bold' }]}>{c.value(totals)}</Text>)}
          </View>
        )}
        {/* No footer on the cover: it is the pack's front sheet, not a site's page. */}
      </Page>

      {data.sites.map((s, i) => (
        <Page key={`${s.detachmentId ?? s.detachmentName}-${i}`} size={data.paper} style={bulkStyles.page}>
          <Text style={bulkStyles.detHead}>{i + 1}. {s.detachmentName}</Text>
          <HardCopyTiles counts={s.counts} />
          {s.rows.length > 0 && <HardCopyLegend align="left" />}
          <SiteBody site={s} docKeys={data.docKeys} scoped={data.scopeLabel != null} />
          <ChasePageFooter siteName={s.detachmentName} />
        </Page>
      ))}
    </Document>
  )
}

