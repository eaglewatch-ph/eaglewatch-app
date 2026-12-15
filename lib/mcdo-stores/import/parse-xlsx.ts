/**
 * XLSX parser for the McDonald's quarterly org-chart spreadsheet.
 *
 * Parses 14 heterogeneous tabs into NormalizedStoreRow[]. Reproduces the
 * behavior of the original intermediate parser that built the May 2026 seed
 * (20260624120100_seed_mcdo_stores.sql), including known quirks:
 *
 * - A numeric-code row WITH an RGM/DM marker is always a store, even when its
 *   email column holds an @ph.mcd.com address (a few RGMs have head-office-style
 *   pii-ok: store names (a place and a mall), not people
 *   addresses: 055 "Lipa, Ayala", 201 "Davao Ilustre", 1063 "Hinigaran",
 *   1082 "Binalbagan"; the 510-row May seed lacks them because the original
 *   parser consumed them as OC separators). It is emitted with rgm_email as
 *   written and leaves the OC context untouched. Only a numeric-code row WITHOUT
 *   an RGM marker that carries @ph.mcd.com still acts as an OC separator.
 * - In the OM-block phase (before the first store row), OC extraction uses a
 *   "digits+spaces only" phone pattern; phones with dashes fail the match and
 *   leave OC context null (JESSIE stores 743-1076 have null OC because the OC's
 *   dash-formatted phone, e.g. "0900-0000000", hits this rule).
 * - "278 EDSA Boni" appears twice in KELLY → dedupeByKey keeps the first.
 *
 * The reader for a tab is chosen by its CONTENT (see detectLayout), not by the
 * PC name in the tab title: McDonald's moves PCs between layouts from quarter
 * to quarter.
 */

import * as XLSX from 'xlsx'
import { coalesce, dedupeByKey } from './normalize'
import { storeKey, type LayoutSuspectSheet, type NormalizedStoreRow, type ParseResult, type ParseWarning } from './types'
import { evaluateSheetLayout } from './layout-check'

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export function parseOrgChartXlsx(buf: Buffer): ParseResult {
  const wb = XLSX.read(buf, { type: 'buffer' })
  const allRows: NormalizedStoreRow[] = []
  const allWarnings: ParseWarning[] = []
  const layoutSuspectSheets: LayoutSuspectSheet[] = []
  const heldOutKeys: string[] = []
  const zeroStoreSheets: string[] = []

  for (const sheetName of wb.SheetNames) {
    const ws = wb.Sheets[sheetName]
    if (!ws) continue
    const { rows, warnings, layoutSuspect, zeroStores } = parseSheet(ws, sheetName)
    allWarnings.push(...warnings)
    if (zeroStores) zeroStoreSheets.push(sheetName)

    if (layoutSuspect) {
      // Withhold: an inserted column means these rows carry their neighbour's
      // values. Keep their KEYS so the diff can spare them from closure — the
      // identity columns sit left of the insertion and are still correct.
      layoutSuspectSheets.push(layoutSuspect)
      for (const r of rows) heldOutKeys.push(storeKey(r.store_code, r.store_name))
      allWarnings.push({
        sheet: sheetName,
        rowRef: 'sheet layout',
        reason: `This tab's columns do not line up — ${layoutSuspect.malformed} of ${layoutSuspect.checked} stores had a contact or email in the wrong column. All ${layoutSuspect.storeCount} stores on this tab were skipped, and none of them will be closed. A column has probably been inserted in McDonald's export template.`,
        raw: sheetName,
        rescuable: false,
      })
      continue
    }

    allRows.push(...rows)
  }

  const { rows, warnings: dedupWarnings } = dedupeByKey(allRows, 'org-chart')
  return {
    rows,
    warnings: [...allWarnings, ...dedupWarnings],
    // Positional layouts, no headers: this path can never PROVE a column is
    // absent. It relies entirely on the blanking-rate signal in the diff.
    absentFields: [],
    presenceBasis: 'inferred',
    layoutSuspectSheets,
    heldOutKeys,
    zeroStoreSheets,
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Grid = string[][]

// The sheet-level parsers produce rows + warnings only; presence is a
// whole-file property stamped once by parseOrgChartXlsx. `layoutSuspect` is
// attached by parseSheet AFTER the sub-parser returns.
type SheetResult = Pick<ParseResult, 'rows' | 'warnings'> & {
  layoutSuspect?: LayoutSuspectSheet | null
  zeroStores?: boolean
}

interface OcData {
  oc_name: string | null
  oc_phone: string | null
  oc_email: string | null
}

interface OmData {
  om_name: string | null
  om_phone: string | null
  om_email: string | null
}

const NULL_OC: OcData = { oc_name: null, oc_phone: null, oc_email: null }

// ---------------------------------------------------------------------------
// Sheet-level dispatcher
// ---------------------------------------------------------------------------

function extractSheetMeta(sheetName: string): { pc: string; region: string } {
  const m = sheetName.match(/RRO\s+(NORTH|SOUTH|VISMIN)\s*-\s*PC\s+(\w+)/i)
  return m
    ? { region: m[1].toUpperCase(), pc: m[2].toUpperCase() }
    : { region: '', pc: '' }
}

type DetectedLayout =
  | { kind: 'jeq'; headerIdx: number }
  | { kind: 'carlo'; headerIdx: number }
  | { kind: 'standard' }

/** How many leading rows are searched for a header row. */
const HEADER_SCAN_ROWS = 10

/** Pick the reader from the sheet's content. JEQ-style: col 0 "REST#". CARLO-style:
 *  col 0 "Store #" plus an EMAIL cell in the same row. Anything else is positional. */
export function detectLayout(grid: Grid): DetectedLayout {
  const limit = Math.min(HEADER_SCAN_ROWS, grid.length)
  for (let i = 0; i < limit; i++) {
    const row = grid[i]
    const col0 = row[0].trim()
    if (/^REST\s*#/i.test(col0)) return { kind: 'jeq', headerIdx: i }
    if (/^STORE\s*#/i.test(col0) && row.some((c) => /EMAIL/i.test(c))) return { kind: 'carlo', headerIdx: i }
  }
  return { kind: 'standard' }
}

function parseSheet(ws: XLSX.WorkSheet, sheetName: string): SheetResult {
  const rawGrid = XLSX.utils.sheet_to_json<string[]>(ws, {
    header: 1,
    blankrows: false,
    defval: '',
    raw: false,
  })

  // Ensure every row is wide enough for safe index access. Padded past the
  // widest configured layout (ARIES emailCol=7) plus MAX_COLUMN_SHIFT, so a
  // recovered right-shift can still read its email column. Trailing empties are
  // inert: every consumer either skips falsy cells or shape-tests them.
  const grid: Grid = rawGrid.map(r => {
    const row = r.map(c => String(c ?? ''))
    while (row.length < 16) row.push('')
    return row
  })

  const { pc, region } = extractSheetMeta(sheetName)

  // A renamed tab nulls region AND pc for every store on it — the same shape of
  // damage as a dropped column, and previously silent. Warn unconditionally on a
  // mismatch: a workbook carrying a cover or summary tab will emit one benign
  // note each, which is a far cheaper failure than the silence it replaces.
  const metaWarnings: ParseWarning[] =
    pc === '' && region === ''
      ? [{
          sheet: sheetName,
          rowRef: 'sheet name',
          reason: 'Tab name did not match the expected "RRO <NORTH|SOUTH|VISMIN> - PC <NAME>" pattern — every store on this tab imports with no region or PC.',
          raw: sheetName,
          rescuable: false,
        }]
      : []

  // Dispatch by CONTENT: a header row near the top picks a header-anchored
  // parser (JEQ-style "REST#" or CARLO-style "Store #" + EMAIL), whatever the PC
  // is called; anything else goes to parseStandard, which uses getLayout(pc) as
  // a positional hint and findColumnShift to recover the real offset. An unknown
  // PC therefore reads with the default layout (contentCol=0) and may yield 0
  // stores — the zero-store warning below surfaces that rather than hiding it.
  const detected = detectLayout(grid)
  const result =
    detected.kind === 'carlo' ? parseCarlo(grid, sheetName, region, pc, detected.headerIdx)
    : detected.kind === 'jeq' ? parseJeq(grid, sheetName, region, pc, detected.headerIdx)
    : parseStandard(grid, sheetName, region, pc)

  // EVERY layout is shape-checked. The header-anchored parsers only find the
  // header ROW; they still read their cells at fixed offsets from it, so an
  // inserted column shifts them just like the positional parser. The check scores
  // only rgm_email / rgm_contact shape, which is layout-agnostic.
  const layoutSuspect = evaluateSheetLayout(sheetName, result.rows)

  // A tab that yields NOTHING was previously silent — the only symptom was a
  // lower total. An unmatched tab name already emits its own warning above, so
  // it does not double-report. Applies to every layout.
  const zeroStores = metaWarnings.length === 0 && result.rows.length === 0
  const zeroWarnings: ParseWarning[] = zeroStores
    ? [{
        sheet: sheetName,
        rowRef: 'no stores',
        reason: 'This tab matched the expected name pattern but produced no stores at all — its column layout has probably changed. Nothing from it was imported, and closures are paused for the whole file because its stores cannot be identified.',
        raw: sheetName,
        rescuable: false,
      }]
    : []

  return {
    ...result,
    warnings: [...metaWarnings, ...zeroWarnings, ...result.warnings],
    layoutSuspect,
    zeroStores,
  }
}

// ---------------------------------------------------------------------------
// Column layout config per PC
// ---------------------------------------------------------------------------

interface Layout {
  contentCol: number        // column with store codes
  markerCol: number         // column with "RGM"/"DM" marker
  emailCol: number          // column with rgm email (store rows)
  runningNumCol: number | null  // column with sequential run numbers, or null
}

// How far left/right of the configured layout the anchor search looks.
export const MAX_COLUMN_SHIFT = 4
const MIN_COLUMN_SHIFT = -2
// A shift must be evidenced by at least this many rows before it is trusted.
export const ANCHOR_MIN_ROWS = 3

/** Rows matching the store-row anchor (numeric code, RGM marker 2 cols later)
 *  when the whole layout is translated by `d`. */
function countAnchorHits(grid: Grid, layout: Layout, d: number): number {
  let n = 0
  for (const row of grid) {
    if (isNumericCode(row[layout.contentCol + d] ?? '') && isRgmMarker(row[layout.markerCol + d] ?? '')) n++
  }
  return n
}

/** Find how far this sheet's store block sits from where `getLayout(pc)` expects.
 *
 *  Every per-PC layout is the SAME shape — markerCol is always contentCol+2 and
 *  emailCol always contentCol+5 — so the configs differ only in a leading
 *  offset. That makes the offset recoverable: locate the anchor and the rest
 *  follows. It fixes a column inserted BEFORE the store code, and a renamed or
 *  unknown PC falling through to the wrong default layout — both of which
 *  otherwise yield ZERO stores for that tab.
 *
 *  It deliberately CANNOT fix an insertion inside the RGM block: the inserted
 *  cell and a person's name are both just text, so rgm_name is unrecoverable.
 *  That case is caught by the shape guard in layout-check.ts instead.
 *
 *  Biased hard toward 0: ties keep the configured layout, so a good file never
 *  moves. Verified a no-op across all 12 positional tabs of the May 2026 file. */
export function findColumnShift(grid: Grid, layout: Layout): number {
  let bestShift = 0
  let bestHits = countAnchorHits(grid, layout, 0)
  for (let d = MIN_COLUMN_SHIFT; d <= MAX_COLUMN_SHIFT; d++) {
    if (d === 0) continue
    if (layout.contentCol + d < 0 || layout.markerCol + d < 0) continue
    const hits = countAnchorHits(grid, layout, d)
    // Strictly better AND substantial — never move on a tie or a single row.
    if (hits > bestHits && hits >= ANCHOR_MIN_ROWS) {
      bestHits = hits
      bestShift = d
    }
  }
  return bestShift
}

function getLayout(pc: string): Layout {
  if (pc === 'ARIES') {
    // DT col=0, running num col=1, code col=2, name col=3, marker col=4, …, email col=7
    return { contentCol: 2, markerCol: 4, emailCol: 7, runningNumCol: 1 }
  }
  if (pc === 'KELLY' || pc === 'JESSIE') {
    // running num col=0, code col=1, name col=2, marker col=3, …, email col=6
    return { contentCol: 1, markerCol: 3, emailCol: 6, runningNumCol: 0 }
  }
  if (pc === 'PARITZ' || pc === 'CHRISTIAN') {
    // empty col=0, code col=1, name col=2, marker col=3, …, email col=6
    return { contentCol: 1, markerCol: 3, emailCol: 6, runningNumCol: null }
  }
  // All other standard sheets: code col=0, name col=1, marker col=2, …, email col=5
  return { contentCol: 0, markerCol: 2, emailCol: 5, runningNumCol: null }
}

// ---------------------------------------------------------------------------
// Phone helpers
// ---------------------------------------------------------------------------

/**
 * Normalize phone for om_phone / oc_phone (store phase):
 * strip spaces and dashes → must be 10-11 digits.
 * Dot-separated phones ("900.000.1234") return null.
 */
function normalizePhone(raw: string | null | undefined): string | null {
  if (!raw) return null
  const digits = raw.replace(/[\s\-]/g, '')
  return /^\d{10,11}$/.test(digits) ? digits : null
}

/**
 * OM-block OC phone normalization: strip spaces ONLY (no dashes).
 * A phone containing dashes will NOT strip to valid digits → returns null,
 * preventing OC context from being set in the OM block.
 */
function normalizePhoneOmBlock(raw: string): string | null {
  const digits = raw.replace(/\s/g, '')
  return /^\d{10,11}$/.test(digits) ? digits : null
}

// ---------------------------------------------------------------------------
// @ph.mcd.com email helpers
// ---------------------------------------------------------------------------

const PH_MCD_COM_RE = /@ph\.mcd\.com/i

function hasPhMcdCom(text: string): boolean {
  return PH_MCD_COM_RE.test(text)
}

function rowHasPhMcdCom(row: string[]): boolean {
  return row.some(c => hasPhMcdCom(c))
}

function extractPhMcdComEmail(text: string): string | null {
  const m = text.match(/([A-Za-z0-9._%+\-]+@ph\.mcd\.com)/i)
  return m ? m[1] : null
}

// ---------------------------------------------------------------------------
// OC text extraction — shared core
// ---------------------------------------------------------------------------

/**
 * Shared OC text-extraction core. Handles the three text formats found in the
 * org-chart spreadsheet:
 *   "Name (Contact: phone email)"        — standard (space/comma/slash sep)
 *   "Name (Contact: phone) email"        — CHRISTIAN (email outside parens)
 *   "Name ( phone / email )"             — JUNAE no-Contact variant
 *
 * Callers supply the two things that differ between the OM-block and store-phase
 * call sites:
 *
 * @param phonePattern - regex that captures the raw phone string (group 1).
 *   OM block: `/^\s*(\d[\d ]*\d|\d)\s*[,\/\s]/` (digits + spaces only, requires
 *   a trailing separator). Store phase: `/^\s*([0-9][0-9\-\. ]*[0-9]|\d+)/`
 *   (dashes and dots allowed, no trailing separator required).
 * @param normalizePhoneFn - normalizer paired with the pattern above.
 *   `normalizePhoneOmBlock` for OM block; `normalizePhone` for store phase.
 * @param onPhoneExtractFail - called whenever phone extraction fails. Receives
 *   the partial context (oc_name resolved so far, oc_email already found) so
 *   the callback can produce the right sentinel. OM block returns `null` to
 *   abort OC extraction; store phase returns a partial OcData with null phone.
 * @param noEmailSentinel - returned immediately when no @ph.mcd.com email is
 *   found. `null` for OM block; `NULL_OC` for store phase.
 */
function extractOcFromText(
  text: string,
  phonePattern: RegExp,
  normalizePhoneFn: (s: string) => string | null,
  onPhoneExtractFail: (partial: { oc_name: string | null; oc_email: string }) => OcData | null,
  noEmailSentinel: OcData | null,
): OcData | null {
  const oc_email = extractPhMcdComEmail(text)
  if (!oc_email) return noEmailSentinel

  // Match "( Contact" (with optional space after paren) as well as "(Contact"
  const contactIdx = text.search(/\(\s*Contact/i)
  const parenIdx = text.indexOf('(')

  if (contactIdx === -1) {
    // "(phone / email)" or "(phone/email)" — no "Contact" keyword
    if (parenIdx === -1) return onPhoneExtractFail({ oc_name: null, oc_email })
    const nameRaw = text.slice(0, parenIdx).trim()
    const innerText = text.slice(parenIdx + 1)
    const phoneMatch = innerText.match(phonePattern)
    const phone = phoneMatch ? normalizePhoneFn(phoneMatch[1]) : null
    if (!phone) return onPhoneExtractFail({ oc_name: coalesce(nameRaw), oc_email })
    return { oc_name: coalesce(nameRaw), oc_phone: phone, oc_email }
  }

  const oc_name = coalesce(text.slice(0, contactIdx).trim())
  const colonIdx = text.indexOf(':', contactIdx)
  if (colonIdx === -1) return onPhoneExtractFail({ oc_name, oc_email })

  const closeParen = text.indexOf(')', contactIdx)
  const emailStart = text.indexOf(oc_email)

  if (closeParen !== -1 && emailStart !== -1 && emailStart > closeParen) {
    // CHRISTIAN format: phone inside parens, email outside
    const insideParens = text.slice(colonIdx + 1, closeParen).trim()
    const phone = normalizePhoneFn(insideParens)
    if (!phone) return onPhoneExtractFail({ oc_name, oc_email })
    return { oc_name, oc_phone: phone, oc_email }
  }

  // Standard format: phone then separator (space/comma/slash) then email
  const afterColon = text.slice(colonIdx + 1)
  const phoneMatch = afterColon.match(phonePattern)
  const phone = phoneMatch ? normalizePhoneFn(phoneMatch[1]) : null
  if (!phone) return onPhoneExtractFail({ oc_name, oc_email })
  return { oc_name, oc_phone: phone, oc_email }
}

// ---------------------------------------------------------------------------
// OC text extraction — OM block (no-dashes phone rule)
// ---------------------------------------------------------------------------

/**
 * Extract OC data from a text-format OC separator row found in the OM block.
 * Returns null if the phone cannot be extracted under the strict OM-block rule
 * (phone may only contain digits and spaces — no dashes). When null is returned,
 * OC context is left untouched by the caller (null OC for subsequent stores).
 */
function extractOcFromTextOmBlock(text: string): OcData | null {
  return extractOcFromText(
    text,
    /^\s*(\d[\d ]*\d|\d)\s*[,\/\s]/,
    normalizePhoneOmBlock,
    () => null,
    null,
  )
}

// ---------------------------------------------------------------------------
// OC text extraction — store phase (dashes allowed in phone)
// ---------------------------------------------------------------------------

function extractOcFromTextStorePhase(text: string): OcData {
  return extractOcFromText(
    text,
    /^\s*([0-9][0-9\-\. ]*[0-9]|\d+)/,
    normalizePhone,
    (partial) => ({ oc_name: partial.oc_name, oc_phone: null, oc_email: partial.oc_email }),
    NULL_OC,
  ) ?? NULL_OC
}

// ---------------------------------------------------------------------------
// OC row, "Name - Operations Consultant" format (KELLY, Sept 2026)
// ---------------------------------------------------------------------------

const OC_TITLE_SUFFIX_RE = /\s*-\s*(?:Operations\s+Consultant|OC)\s*$/i

/**
 * OC row of the form: content cell "Emilio Example - Operations Consultant", a
 * phone in some later column, the @ph.mcd.com address in the email column.
 * Returns null when the row is not that shape, so the older text formats
 * ("Name (Contact: phone email)") are tried as before.
 */
function extractOcFromTitleRow(row: string[], contentCol: number, emailCol: number): OcData | null {
  const label = row[contentCol].trim()
  if (!OC_TITLE_SUFFIX_RE.test(label)) return null
  const oc_email = extractPhMcdComEmail(row[emailCol]) ?? extractPhMcdComEmail(row.join(' '))
  if (!oc_email) return null
  let oc_phone: string | null = null
  for (let c = 0; c < row.length; c++) {
    if (c === contentCol) continue
    oc_phone = normalizePhone(row[c].trim())
    if (oc_phone) break
  }
  return { oc_name: coalesce(label.replace(OC_TITLE_SUFFIX_RE, '')), oc_phone, oc_email }
}

// ---------------------------------------------------------------------------
// om_name extraction helpers
// ---------------------------------------------------------------------------

function extractOmName(cell: string): string | null {
  let name = cell.trim()
  // Strip leading "OM" prefix (case insensitive), with any dash/colon after it
  name = name.replace(/^OM\b/i, '')
  // Strip trailing "_OM..." suffix (e.g. ARIES "ARIES KVITHO WYETVOM_OM N4")
  name = name.replace(/_OM\s*.*$/i, '')
  // "OM - Henry C. Example", "OM: Kelly Example -", "-Eric Example"
  name = name.replace(/^[\s:-]+|[\s:-]+$/g, '')
  return coalesce(name)
}

/** Region / profit-centre labels that sit at the top of a tab and are never a person. */
const OM_LABEL_RES = [/REGION/i, /^RRO\b/i, /PROFIT CENTER/i, /^VISMIN\s*\+?$/i]

/** Cells that name the columns of a store table, so the row is a header, not an OM. */
const HEADER_CELL_RES = [/^store\s*name$/i, /^rest\s*#$/i, /^store\s*#$/i, /^rgm\s*name$/i]

function isHeaderRow(row: string[]): boolean {
  return row.some((c) => HEADER_CELL_RES.some((re) => re.test(c.trim())))
}

/** Operations-consultant rows ("Name - Operations Consultant", "Name - OC", "Name (Contact: ...)"). */
const OC_ROW_RES = [/Operations\s+Consultant/i, /-\s*OC\s*$/i, /\(\s*Contact/i]

/**
 * om_name from the OM block (the rows above the first store). An explicit OM row
 * ("OM JUNAE EXAMPLE", "OM - Henry C. Example") wins wherever it sits, in ANY
 * column (KELLY keeps its top rows in col 0 while store codes are in col 1);
 * only when there is none do we fall back to the first name-like cell of the
 * content column, skipping region labels, header rows, OC rows, phones and emails.
 */
function findOmName(block: string[][], contentCol: number): string | null {
  for (const row of block) {
    for (const raw of row) {
      const cell = (raw ?? '').trim()
      if (cell.includes('@') || !/^OM\b/i.test(cell)) continue
      const name = extractOmName(cell)
      if (name) return name
    }
  }
  for (const row of block) {
    const cell = (row[contentCol] ?? '').trim()
    if (cell.length === 0) continue
    if (OM_LABEL_RES.some((re) => re.test(cell))) continue
    if (OC_ROW_RES.some((re) => re.test(cell))) continue
    if (isHeaderRow(row)) continue
    if (cell.includes('@') || normalizePhone(cell)) continue
    const name = extractOmName(cell)
    if (name) return name
  }
  return null
}

// ---------------------------------------------------------------------------
// Store-row helpers
// ---------------------------------------------------------------------------

/** Canonical store name: drops a leading "McDonald's " (any case, straight or
 *  curly apostrophe, or none) and a trailing "(OIC)" note, and collapses runs of
 *  whitespace. Other parentheticals — "(FSDT)", "(IS)", "(Mall)", "(JV)" — are
 *  part of the name and stay. */
export function normalizeStoreName(raw: string): string {
  return raw
    .replace(/^\s*mcdonald['\u2019\u2018`]?s\s+/i, '')
    .replace(/\s*\(\s*OIC\s*\)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function isNumericCode(val: string): boolean {
  return /^\d{1,4}$/.test(val.trim())
}

function isRgmMarker(val: string): boolean {
  const t = val.trim()
  return t.startsWith('RGM') || t === 'DM'
}

// ---------------------------------------------------------------------------
// Standard sheet parser (AYA, ERIC, HENRY, KELLY, MARLON, PARITZ, JUNAE,
// CHAY, ARIES, JESSIE, CHRISTIAN)
// ---------------------------------------------------------------------------

function parseStandard(
  grid: Grid,
  sheetName: string,
  region: string,
  pc: string,
): SheetResult {
  const base = getLayout(pc)
  // Translate the whole layout by the recovered offset. A uniform translation
  // preserves every relationship the parser relies on (marker at +2, email at
  // +5, the OC running-number column), so shift 0 is bit-for-bit the old path.
  const shift = findColumnShift(grid, base)
  const contentCol = base.contentCol + shift
  const markerCol = base.markerCol + shift
  const emailCol = base.emailCol + shift
  const runningNumCol = base.runningNumCol === null ? null : base.runningNumCol + shift
  const rows: NormalizedStoreRow[] = []
  const warnings: ParseWarning[] = []

  // Find first store row index — require strict "RGM" prefix (not "DM") so that
  // sheets like HENRY where a "DM" store appears before the first "RGM" row keep
  // that DM row inside the OM block rather than emitting it as a store.
  let firstStoreIdx = grid.length
  for (let i = 0; i < grid.length; i++) {
    const row = grid[i]
    if (isNumericCode(row[contentCol]) && row[markerCol].trim().startsWith('RGM')) {
      firstStoreIdx = i
      break
    }
  }

  // ---- OM block scan (rows 0 .. firstStoreIdx-1) --------------------------
  const om: OmData = { om_name: null, om_phone: null, om_email: null }
  let oc: OcData = { ...NULL_OC }
  om.om_name = findOmName(grid.slice(0, firstStoreIdx), contentCol)

  for (let i = 0; i < firstStoreIdx; i++) {
    const row = grid[i]

    // "Name - Operations Consultant" OC row: its address AND phone are the OC's, not the OM's —
    // so this runs before the OM phone scan, which would otherwise take the OC's number.
    const titledOc = extractOcFromTitleRow(row, contentCol, emailCol)
    if (titledOc) {
      oc = titledOc
      continue
    }

    // om_phone: find first valid phone in any cell
    if (om.om_phone === null) {
      for (const cell of row) {
        const phone = normalizePhone(cell.trim())
        if (phone) {
          om.om_phone = phone
          break
        }
      }
    }

    // om_email + OC: look for @ph.mcd.com in any cell
    if (rowHasPhMcdCom(row)) {
      // Collect all cells' text to find the email and OC info
      const fullText = row.join(' ')
      const email = extractPhMcdComEmail(fullText)
      if (email && om.om_email === null) {
        om.om_email = email
      }
      // Try OC extraction (OM block rule: no dashes in phone)
      const candidate = extractOcFromTextOmBlock(row[contentCol])
      if (candidate) {
        oc = candidate
      }
    }
  }

  // ---- Store processing phase (rows firstStoreIdx .. end) -----------------
  for (let i = firstStoreIdx; i < grid.length; i++) {
    const row = grid[i]
    const codeCell = row[contentCol].trim()

    // ---- Valid store row (first: an RGM/DM marker makes it a store, whatever its email) ----
    if (isNumericCode(codeCell) && isRgmMarker(row[markerCol])) {
      // Column layout invariant (all standard sheets):
      //   contentCol+0 = store code   contentCol+1 = store name
      //   contentCol+2 = markerCol    contentCol+3 = rgm_name
      //   contentCol+4 = rgm_contact  emailCol     = rgm_email
      // A future column insertion between any two of these would shift the
      // +N offsets — update getLayout() and these reads together.
      const store_name = coalesce(normalizeStoreName(row[contentCol + 1]))
      if (!store_name) {
        warnings.push({
          sheet: sheetName,
          rowRef: `row ${i + 1}`,
          reason: `Store code ${codeCell} has no name in the expected column — skipped.`,
          raw: row.filter((c) => c).join(' | '),
        })
        continue
      }
      rows.push({
        store_code: codeCell,
        store_name,
        region: region || null,
        pc: pc || null,
        om_name: om.om_name,
        om_phone: om.om_phone,
        om_email: om.om_email,
        oc_name: oc.oc_name,
        oc_phone: oc.oc_phone,
        oc_email: oc.oc_email,
        rgm_name: coalesce(row[contentCol + 3]),
        rgm_contact: coalesce(row[contentCol + 4].replace(/\s+/g, '')),
        rgm_email: coalesce(row[emailCol]),
      })
      continue
    }

    // ---- "Name - Operations Consultant" OC row -------------------------------
    const titledOc = extractOcFromTitleRow(row, contentCol, emailCol)
    if (titledOc) {
      oc = titledOc
      continue
    }

    // ---- Multi-column OC: numeric-code row WITHOUT an RGM marker whose email
    // column holds @ph.mcd.com. (A row WITH a marker is a store, handled above.)
    if (isNumericCode(codeCell) && hasPhMcdCom(row[emailCol])) {
      // Consumed as an OC separator — not emitted
      const oc_email = extractPhMcdComEmail(row[emailCol]) ?? null
      const oc_name_raw = runningNumCol !== null ? row[runningNumCol] : row[0]
      const oc_phone_col = emailCol > 0 ? row[emailCol - 1] : ''
      oc = {
        oc_name: coalesce(oc_name_raw),
        oc_phone: normalizePhone(oc_phone_col),
        oc_email,
      }
      warnings.push({
        sheet: sheetName,
        rowRef: `row ${i + 1}`,
        reason: `Store row ${codeCell} consumed as OC separator (email column contains @ph.mcd.com)`,
        raw: row.filter(c => c).join(' | '),
      })
      continue
    }

    // ---- Text-format OC row: @ph.mcd.com embedded in text at contentCol ----
    if (rowHasPhMcdCom(row) && !isRgmMarker(row[markerCol])) {
      const ocText = row[contentCol]
      if (hasPhMcdCom(ocText)) {
        oc = extractOcFromTextStorePhase(ocText)
      } else {
        // @ph.mcd.com in a non-content column (unusual) — leave OC unchanged
      }
      continue
    }

    // Skip trailers: NSO, STO, TRA, PCT, HRBP, FMA, TOTAL, summary lines
  }

  return { rows, warnings }
}

// ---------------------------------------------------------------------------
// CARLO-style parser (header-anchored, OC by col 0 = "OC")
// ---------------------------------------------------------------------------
// Layout: header row found by detectLayout ("Store #" | "STORE" | "NAME" | "CP #" | "EMAIL ADD");
//   rows above it are the OM block, rows below are stores and OC rows.
//   OC row: col 0="OC", col 2=oc_name, col 3=oc_phone, col 4=oc_email
//   Store row: col 0=numeric code, col 1=name, col 2=rgm_name, col 3=contact, col 4=email

function parseCarlo(
  grid: Grid,
  sheetName: string,
  region: string,
  pc: string,
  headerIdx: number,
): SheetResult {
  const rows: NormalizedStoreRow[] = []
  const warnings: ParseWarning[] = []

  const om: OmData = { om_name: null, om_phone: null, om_email: null }
  let oc: OcData = { ...NULL_OC }

  // OM block: every row above the detected header
  om.om_name = findOmName(grid.slice(0, headerIdx), 0)
  for (let i = 0; i < headerIdx; i++) {
    const row = grid[i]
    const cell0 = row[0].trim()

    if (om.om_phone === null) {
      const phone = normalizePhone(cell0)
      if (phone) om.om_phone = phone
    }

    if (om.om_email === null && hasPhMcdCom(cell0)) {
      om.om_email = extractPhMcdComEmail(cell0)
    }
  }

  // Store + OC rows start right after the detected header
  for (let i = headerIdx + 1; i < grid.length; i++) {
    const row = grid[i]
    const col0 = row[0].trim()

    // OC row: col 0 === "OC" (case insensitive)
    if (col0.toUpperCase() === 'OC') {
      oc = {
        oc_name: coalesce(row[2]),
        oc_phone: normalizePhone(row[3]),
        oc_email: coalesce(row[4]),
      }
      continue
    }

    // Skip non-numeric rows (STO, Acquisition, TRA, Extra RGM, etc.)
    if (!isNumericCode(col0)) continue

    const store_name = coalesce(normalizeStoreName(row[1]))
    if (!store_name) {
      warnings.push({
        sheet: sheetName,
        rowRef: `row ${i + 1}`,
        reason: `Store code ${col0} has no name in the expected column — skipped.`,
        raw: row.filter((c) => c).join(' | '),
      })
      continue
    }

    rows.push({
      store_code: col0,
      store_name,
      region: region || null,
      pc: pc || null,
      om_name: om.om_name,
      om_phone: om.om_phone,
      om_email: om.om_email,
      oc_name: oc.oc_name,
      oc_phone: oc.oc_phone,
      oc_email: oc.oc_email,
      rgm_name: coalesce(row[2]),
      rgm_contact: coalesce(row[3].replace(/\s+/g, '')),
      rgm_email: coalesce(row[4]),
    })
  }

  return { rows, warnings }
}

// ---------------------------------------------------------------------------
// JEQ-style parser (header-anchored, OC by col 0 = text + col 4 = @ph.mcd.com)
// ---------------------------------------------------------------------------
// Layout: header row found by detectLayout ("REST#" | "STORE NAME" | "RGM" | "CONTACT#" | "EMAIL ADD");
//   rows above it are the OM block, rows below are stores and OC rows.
//   OC row: col 0=oc_name (text), col 2=territory (ignore), col 3=oc_phone, col 4=oc_email
//   Store row: col 0=numeric code, col 1=name, col 2=rgm_name, col 3=contact, col 4=email

function parseJeq(
  grid: Grid,
  sheetName: string,
  region: string,
  pc: string,
  headerIdx: number,
): SheetResult {
  const rows: NormalizedStoreRow[] = []
  const warnings: ParseWarning[] = []

  const om: OmData = { om_name: null, om_phone: null, om_email: null }
  let oc: OcData = { ...NULL_OC }

  // OM block: every row above the detected header
  om.om_name = findOmName(grid.slice(0, headerIdx), 0)
  for (let i = 0; i < headerIdx; i++) {
    const row = grid[i]
    const cell0 = row[0].trim()

    if (om.om_phone === null) {
      const phone = normalizePhone(cell0)
      if (phone) om.om_phone = phone
    }

    if (om.om_email === null && hasPhMcdCom(cell0)) {
      om.om_email = extractPhMcdComEmail(cell0)
    }
  }

  // Store + OC rows start right after the detected header
  for (let i = headerIdx + 1; i < grid.length; i++) {
    const row = grid[i]
    const col0 = row[0].trim()
    const col4 = row[4].trim()

    // OC row: col 0 is non-numeric text AND col 4 contains @ph.mcd.com
    if (!isNumericCode(col0) && col0.length > 0 && hasPhMcdCom(col4)) {
      oc = {
        oc_name: coalesce(col0),
        oc_phone: normalizePhone(row[3]),
        oc_email: extractPhMcdComEmail(col4),
      }
      continue
    }

    // Skip non-numeric col 0 (PCTRA, "RGM Wmall Franchise", empty, etc.)
    if (!isNumericCode(col0)) continue

    const store_name = coalesce(normalizeStoreName(row[1]))
    if (!store_name) {
      warnings.push({
        sheet: sheetName,
        rowRef: `row ${i + 1}`,
        reason: `Store code ${col0} has no name in the expected column — skipped.`,
        raw: row.filter((c) => c).join(' | '),
      })
      continue
    }

    rows.push({
      store_code: col0,
      store_name,
      region: region || null,
      pc: pc || null,
      om_name: om.om_name,
      om_phone: om.om_phone,
      om_email: om.om_email,
      oc_name: oc.oc_name,
      oc_phone: oc.oc_phone,
      oc_email: oc.oc_email,
      rgm_name: coalesce(row[2]),
      rgm_contact: coalesce(row[3].replace(/\s+/g, '')),
      rgm_email: coalesce(row[4]),
    })
  }

  return { rows, warnings }
}
