// lib/doc201/hard-copies-rows.ts
//
// The Hard copies pack's row model (PDF and Excel share it), kept free of @react-pdf and ExcelJS so the tests read it without rendering.
// The pack is the paper twin of the Overview "Hard copies outstanding" card: per site, a guard x document grid of the ORIGINALS HR still
// lacks for documents that are on file and NOT expired. The compliance pack (chase-pdf-rows.ts) lists expired documents only.
//
// Input = projection rows already narrowed to the card's own row predicate (isCardRow: current lane, active, not expired, guard has a
// detachment; lib/doc201/hard-copies-load.ts). Per cell the existing "Bring original" line decides what is owed (buildBringOriginalLines),
// and the tiles are the card's own columns read off the same rows (hard copy missing / due date set / past due date / with supervisor),
// so a site's tiles equal that site's row of the card's By-detachment table.
//
// No clock: `today` is a PHT day key passed in.

import { buildBringOriginalLines, type BringOriginalLine } from '@/lib/doc201/bring-original'
import { filterBringLines, type Doc201DocSelection } from '@/lib/doc201/doc-selection'
import { DOC201_GRID_KEYS, type Doc201GridKey } from '@/lib/doc201/expiry'
import { staffTagLabel } from '@/lib/doc201/staff-tag'
import type { CopyListRow } from '@/lib/doc201/copy-badges'
import { diffDaysPHT } from '@/lib/datetime/pht'
import { compiledNameCell, dayMonthLabel, type PdfCell } from '@/lib/doc201/pdf/chase-pdf-rows'

const GRID_KEY_SET = new Set<string>(DOC201_GRID_KEYS)

/** The card's four numbers for one site (+ guards). `owed` is the card's "Hard copy missing"; `dueDateSet` includes the past-due ones, exactly as
 *  the card's "Due date set" column does (its filter is "has a deadline"), so "Past due date" is a part of it, not an addition. */
export interface HardCopyCounts {
  guards: number
  owed: number
  dueDateSet: number
  pastDue: number
  withSupervisor: number
}

export interface HardCopyGuardRow {
  employeeId: string
  name: string
  /** "Supervisor" / "SA" / "Office" for a non-guard (the lists include them on purpose); absent for guards. */
  roleTag?: string
  guardCode: string | null
  /** The owed original per SELECTED grid document (absent key = nothing owed for it). */
  cells: Partial<Record<Doc201GridKey, BringOriginalLine>>
  /** Owed originals of documents outside the nine grid columns (the grid has no column for them), in label order. */
  others: BringOriginalLine[]
  /** Everything this guard owes (grid cells + others): the "Owed" column. */
  owed: number
}

export interface HardCopySite {
  detachmentId: string | null
  detachmentName: string
  counts: HardCopyCounts
  rows: HardCopyGuardRow[]
}

/** The card's By-detachment columns for one site, under the card's own field names (HardCopyDetachmentRow). */
export function hardCopySummaryRow(site: HardCopySite): { detachmentId: string | null; detachmentName: string; hardMissing: number; promised: number; overdue: number; withSupervisor: number; guards: number } {
  return {
    detachmentId: site.detachmentId, detachmentName: site.detachmentName,
    hardMissing: site.counts.owed, promised: site.counts.dueDateSet, overdue: site.counts.pastDue, withSupervisor: site.counts.withSupervisor, guards: site.counts.guards,
  }
}

/** The card's "All detachments" row. */
export function hardCopyTotals(sites: readonly HardCopySite[]): HardCopyCounts {
  const t: HardCopyCounts = { guards: 0, owed: 0, dueDateSet: 0, pastDue: 0, withSupervisor: 0 }
  for (const s of sites) {
    t.guards += s.counts.guards; t.owed += s.counts.owed; t.dueDateSet += s.counts.dueDateSet
    t.pastDue += s.counts.pastDue; t.withSupervisor += s.counts.withSupervisor
  }
  return t
}

// ------------------------------------------------------------------------------------------------------------------- paper cell

/** The words a hard-copy cell prints (day-month dates, as the compliance grid does). Exported so the tests fit-check every possible value.
 *  `supervisor` is the full phrase (the "Other documents" lines and the sheets); `supervisorCell` is its grid-cell short form: at nine document
 *  columns (the license training certificate joined) a cell has 38pt of text and "w/ supervisor" is 41.2pt at 7pt. */
export const HARD_COPY_CELL_WORDS = { line1: 'bring orig.', pastDue: 'past due', supervisor: 'w/ supervisor', supervisorCell: 'w/ superv.' } as const
export const hardCopyDueText = (isoDay: string): string => `due ${dayMonthLabel(isoDay)}`

/**
 * What one owed original prints in its document's column: "bring orig." and, under it, `due 20 Nov` / `past due` / `w/ superv.`; just
 * "bring orig." while nobody has set a date. Fixed vocabulary, no free text, so it always fits a document column at 7pt. Red = past the
 * promised day, amber = owed, muted = a supervisor already holds it.
 */
export function hardCopyCellFor(line: BringOriginalLine | undefined): PdfCell {
  if (!line) return {}
  if (line.possession === 'with_supervisor') {
    // A supervisor-held paper can carry the hand-over date they promised HR: that date (or its lateness) is the news, so it takes line 2 and
    // "w/ superv." moves up to line 1. Without a date it stays "bring orig." over "w/ superv.".
    if (line.deadline === 'overdue') return { line1: { text: HARD_COPY_CELL_WORDS.supervisorCell, tone: 'muted' }, line2: { text: HARD_COPY_CELL_WORDS.pastDue, tone: 'red' } }
    if (line.dueDate) return { line1: { text: HARD_COPY_CELL_WORDS.supervisorCell, tone: 'muted' }, line2: { text: hardCopyDueText(line.dueDate), tone: 'amber' } }
    return { line1: { text: HARD_COPY_CELL_WORDS.line1, tone: 'amber' }, line2: { text: HARD_COPY_CELL_WORDS.supervisorCell, tone: 'muted' } }
  }
  if (line.deadline === 'overdue') return { line1: { text: HARD_COPY_CELL_WORDS.line1, tone: 'red' }, line2: { text: HARD_COPY_CELL_WORDS.pastDue, tone: 'red' } }
  if (line.dueDate) return { line1: { text: HARD_COPY_CELL_WORDS.line1, tone: 'amber' }, line2: { text: hardCopyDueText(line.dueDate), tone: 'amber' } }
  return { line1: { text: HARD_COPY_CELL_WORDS.line1, tone: 'amber' } }
}

/** Status words of the Excel cells (the card's own column names). */
export type HardCopyStatus = 'Hard copy missing' | 'Due date set' | 'Past due date' | 'With supervisor' | 'With supervisor, past due'
export function hardCopyStatus(line: BringOriginalLine): HardCopyStatus {
  if (line.possession === 'with_supervisor') return line.deadline === 'overdue' ? 'With supervisor, past due' : 'With supervisor'
  if (line.deadline === 'overdue') return 'Past due date'
  return line.dueDate ? 'Due date set' : 'Hard copy missing'
}

/** One owed original outside the grid as a short phrase: "Pag-IBIG MDF — due 20 Nov", "TIN — past due", "SSS — w/ supervisor, due 20 Nov", "Birth Cert". */
export function hardCopyOtherText(line: BringOriginalLine): string {
  if (line.possession === 'with_supervisor') {
    const when = line.deadline === 'overdue' ? HARD_COPY_CELL_WORDS.pastDue : line.dueDate ? hardCopyDueText(line.dueDate) : null
    return `${line.label} — ${HARD_COPY_CELL_WORDS.supervisor}${when ? `, ${when}` : ''}`
  }
  if (line.deadline === 'overdue') return `${line.label} — ${HARD_COPY_CELL_WORDS.pastDue}`
  return line.dueDate ? `${line.label} — ${hardCopyDueText(line.dueDate)}` : line.label
}

/** The line under a guard's grid row for the owed originals that have no column: "Other: A — due 20 Nov; B — past due". Null = none. */
export function hardCopyOthersNote(others: readonly BringOriginalLine[]): string | null {
  return others.length === 0 ? null : `Other documents: ${others.map(hardCopyOtherText).join('; ')}`
}

/** The empty-site sentence, worded by the `?types=` scope like the compliance sheet's ChaseListEmpty: a filtered list can only vouch for the documents
 *  it covers. `scoped` = a selection is active (the pack's scopeLabel is not null). */
export const hardCopyEmptyText = (scoped: boolean): string => scoped
  ? 'Nothing outstanding for the selected documents — HR holds the original of every selected document on file here.'
  : 'Nothing outstanding — HR holds the original of every document on file here.'
/** The cover's tag after a site that owes nothing. */
export const hardCopyNothingTag = (scoped: boolean): string => (scoped ? ' — nothing outstanding (selected)' : ' — nothing outstanding')

// -------------------------------------------------------------------------------------------------------------------- the builder

const collator = new Intl.Collator('en-PH', { sensitivity: 'accent' })
const byText = (a: string, b: string) => collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0)

/**
 * Projection rows (the card's rows) -> sites, each with its guard x document grid and the card's tiles.
 *
 * `selection` is the `?types=` include-list (grid documents + `other`), applied to the owed originals before anything is counted, so the
 * tiles, the rows and the Excel all follow the same selection. `employeeTypes` carries the role tag. `emptySites` are detachments the
 * caller asked for by name that owe nothing: they still get a site (zero counts, no rows) so a selected site never silently vanishes.
 * Sites run most-owed first (the card's default order), then name; guards A-Z.
 */
export function buildHardCopySites(args: {
  rows: readonly CopyListRow[]
  today: string
  selection: Doc201DocSelection
  employeeTypes?: ReadonlyMap<string, string | null>
  emptySites?: ReadonlyArray<{ id: string; name: string }>
}): HardCopySite[] {
  // The card counts every current-lane row (SQL: lane current, not expired), but buildBringOriginalLines skips a current row with no record_id
  // ("nothing on file"). That is right for the checklists, yet the LESC row legitimately has none (its expiry comes from employees and the
  // record is LEFT JOINed), so it would drop out of the pack and the pack would undercount the card. Here a current-lane row IS the document
  // on file, so mark it as such for the builder; the placeholder never leaves this function (lines carry no record id).
  const onFile = args.rows.map((r) => (r.lane === 'current' && !r.record_id ? { ...r, record_id: `no-record:${r.employee_id}:${r.doc_key}` } : r))
  // The source row of each line, for the tiles (the card's "due date set" counts a supervisor-held paper that carries a hand-over date).
  const rowOf = new Map<string, CopyListRow>()
  for (const r of args.rows) {
    const k = `${r.employee_id}:${r.doc_key}`
    const prev = rowOf.get(k)
    if (!prev || (prev.lane === 'current' && r.lane === 'pending')) rowOf.set(k, r)
  }
  // buildBringOriginalLines blanks the date of a supervisor-held paper (the checklists only say who holds it), but the card still counts its
  // hand-over date and lateness, so the pack puts them back on the line from its source row: the printed detail then explains the tiles.
  const lines = filterBringLines(buildBringOriginalLines(onFile, args.today), args.selection).map((l) => {
    const promised = l.possession === 'with_supervisor' ? rowOf.get(`${l.employeeId}:${l.docKey}`)?.promised_by : null
    if (!promised) return l
    const late = diffDaysPHT(promised, args.today)
    return { ...l, dueDate: promised, deadline: late > 0 ? 'overdue' as const : 'due' as const, overdueDays: late > 0 ? late : null }
  })

  const byDet = new Map<string, BringOriginalLine[]>()
  for (const l of lines) {
    const k = l.detachmentId ?? ''
    const a = byDet.get(k)
    if (a) a.push(l); else byDet.set(k, [l])
  }

  const sites: HardCopySite[] = [...byDet.entries()].map(([detId, ls]) => {
    const guards = new Map<string, HardCopyGuardRow>()
    for (const l of ls) {
      let g = guards.get(l.employeeId)
      if (!g) {
        const roleTag = staffTagLabel(args.employeeTypes?.get(l.employeeId) ?? l.employeeType)
        g = { employeeId: l.employeeId, name: l.guardName, ...(roleTag ? { roleTag } : {}), guardCode: l.guardCode, cells: {}, others: [], owed: 0 }
        guards.set(l.employeeId, g)
      }
      if (GRID_KEY_SET.has(l.docKey)) g.cells[l.docKey as Doc201GridKey] = l; else g.others.push(l)
      g.owed += 1
    }
    for (const g of guards.values()) g.others.sort((a, b) => byText(a.label, b.label) || byText(a.docKey, b.docKey))
    const sourceRows = ls.map((l) => rowOf.get(`${l.employeeId}:${l.docKey}`))
    return {
      detachmentId: detId || null,
      detachmentName: ls[0].detachmentName ?? '(no detachment)',
      counts: {
        guards: guards.size,
        owed: ls.length,
        dueDateSet: sourceRows.filter((r) => r && r.deadline !== 'none').length,
        pastDue: sourceRows.filter((r) => r && r.deadline === 'overdue').length,
        withSupervisor: sourceRows.filter((r) => r && r.possession === 'with_supervisor').length,
      },
      rows: [...guards.values()].sort((a, b) => byText(a.name, b.name) || byText(a.employeeId, b.employeeId)),
    }
  })

  const seen = new Set(sites.map((s) => s.detachmentId))
  for (const e of args.emptySites ?? []) {
    if (seen.has(e.id)) continue
    seen.add(e.id)
    sites.push({ detachmentId: e.id, detachmentName: e.name, counts: { guards: 0, owed: 0, dueDateSet: 0, pastDue: 0, withSupervisor: 0 }, rows: [] })
  }
  return sites.sort((a, b) => b.counts.owed - a.counts.owed || byText(a.detachmentName, b.detachmentName) || byText(a.detachmentId ?? '', b.detachmentId ?? ''))
}

// ------------------------------------------------------------------------------------------------------------------ the printed grid

/** One site's printed rows for the shared grid table (lib/doc201/pdf/Detachment201Pdf.tsx ChaseGridTable): a cell per column in `docKeys`
 *  order, "Owed" as the tally, and the line for documents that have no column. */
export function hardCopyGridRows(site: HardCopySite, docKeys: readonly Doc201GridKey[]): Array<{
  name: string; roleTag?: string; guardCode: string | null; cells: PdfCell[]; tally: string; note: string | null
}> {
  return site.rows.map((r) => ({
    name: r.name,
    ...(r.roleTag ? { roleTag: r.roleTag } : {}),
    guardCode: r.guardCode,
    cells: docKeys.map((k) => hardCopyCellFor(r.cells[k])),
    tally: String(r.owed),
    note: hardCopyOthersNote(r.others),
  }))
}

/** The compiled Hard copies list (`?layout=list`): every site's printed rows in ONE list, the name cell "Guard Name - Detachment". Sites keep the
 *  order they arrive in (most owed first, as the pack and the card sort them) and each its A-Z guards; a site that owes nothing adds no rows. */
export function hardCopyCompiledGridRows(sites: readonly HardCopySite[], docKeys: readonly Doc201GridKey[]): ReturnType<typeof hardCopyGridRows> {
  return sites.flatMap((s) => hardCopyGridRows(s, docKeys).map((r) => ({ ...r, name: compiledNameCell(r.name, s.detachmentName) })))
}
