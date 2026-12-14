// SERVER-ONLY file reader for "Import Client IDs" (spec §3.4). Reads cell values only, with its own CSV splitter and its
// own .xlsx cell reader; SheetJS is used for its pure cell-address helpers and types, never to parse an upload.
// CSV is decoded by BOM sniffing (UTF-8, UTF-16 LE/BE), else UTF-8 with a windows-1252 fallback when UTF-8 decoding
// yields U+FFFD. The first non-empty row with >= 2 cells is the header.
import 'server-only'
import { inflateRawSync } from 'node:zlib'
import * as XLSX from 'xlsx'
import { IMPORT_MAX_ROWS, type Grid, type GridCell } from './client-id-import'

export const IMPORT_MAX_BYTES = 5 * 1024 * 1024
const MAX_SCAN_ROWS = IMPORT_MAX_ROWS + 62
// The CSV splitter reads ONE row more than we accept: if that extra row exists, the parsed range itself proves the sheet
// is longer than the window. The .xlsx reader stops at the same point, and its range also covers the sheet's dimension tag.
const PARSE_ROWS = MAX_SCAN_ROWS + 1
const MAX_COLUMNS = 50
// No cell may carry more than this many characters (R1-B1). Company and group names are 1-120 characters; 500 leaves room for a
// long notes column. The cap is applied while the text is read: a shared string is stored once but copied into every cell that
// references it, and each name is later normalised and compared with every client, so one 2 MB string referenced by 1,000 cells
// would cost gigabytes of heap and minutes of CPU. 1,062 rows x 50 columns x 500 characters (even all referencing one string)
// stays under 27 MB, so no aggregate limit is needed on top. A longer cell refuses the file; nothing is truncated silently.
export const CELL_MAX_CHARS = 500
// Escapes shrink text when decoded (_xHHHH_ is 7 characters for 1), so a cell is only declared too long, without decoding it
// all, once its raw text passes this many characters.
const CELL_MAX_RAW = CELL_MAX_CHARS * 8
// Zip bomb guard: a 5 MB .xlsx may declare (or, if the header lies, really contain) gigabytes of XML. 20 MB of
// uncompressed XML is far above any real client list (final review A4).
const MAX_UNZIPPED_BYTES = 20 * 1024 * 1024
const TOO_BIG = 'This file is too large once unpacked. Remove unused sheets or save only the client columns and retry.'
const ZIP_REFUSED = 'This workbook has an unusual internal structure. Save it again as .xlsx or .csv and retry.'
const NOT_CSV = 'This file is a workbook, not a CSV. Upload it with its .xlsx name.'
const UNREADABLE = 'Could not read this file. Save it again as .xlsx or .csv and retry.'
const TOO_MANY_SHEETS = 'This workbook has too many sheets. Copy the client sheet into a new workbook (or save it as .csv) and retry.'
const NO_WORKSHEET = 'This file has no worksheet.'
const SHEET_NOT_FOUND = 'That worksheet was not found in the file. Choose one from the list.'
const OLD_WORKBOOK = 'This workbook is in the old .xls (or a password-protected) Excel format. Save it as .xlsx or .csv and retry.'
// `sheets` / `sheet` are set once the workbook's sheet list is known (the .xlsx cannot be listed before it unzips): the list
// and the sheet the failure belongs to, so the UI can show the picker beside the error (R3-B1).
// `code` is a stable machine tag for the refusal: the Client IDs import shows `message` as is, while another importer that
// shares this reader (Biometrics) maps the code to its own wording. Errors raised by a caller itself carry no code.
export type ImportReadCode =
  | 'unpacked_too_large' | 'zip_refused' | 'not_csv' | 'unreadable' | 'too_many_sheets' | 'no_worksheet'
  | 'sheet_not_found' | 'old_workbook' | 'cell_too_long' | 'file_too_large' | 'bad_extension'
  | 'window_rows' | 'window_columns' | 'no_header' | 'too_many_rows' | 'limit_rows' | 'limit_columns' | 'limit_cells'
export class ImportReadError extends Error {
  sheets?: string[]
  sheet?: string
  // Set for 'cell_too_long': the 1-based sheet row and the A1 address of the offending cell.
  row?: number
  cell?: string
  constructor(message: string, readonly code?: ImportReadCode) {
    super(message)
  }
}

const cellTooLong = (r: number, c: number): ImportReadError => {
  const cell = XLSX.utils.encode_cell({ r, c })
  const err = new ImportReadError(
    `Row ${r + 1} (cell ${cell}) has text longer than ${CELL_MAX_CHARS} characters. Company and group names are much shorter: shorten or clear that cell and retry.`, 'cell_too_long')
  err.row = r + 1
  err.cell = cell
  return err
}

/** Decode CSV bytes: UTF-8 BOM dropped, UTF-16LE/BE by BOM, else UTF-8 with a windows-1252 fallback when it is not valid UTF-8. */
export function decodeCsv(buf: Buffer): string {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString('utf8')
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2))
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf.subarray(2))
  const utf8 = buf.toString('utf8')
  return utf8.includes('�') ? new TextDecoder('windows-1252').decode(buf) : utf8
}

// NORMALIZE, THEN READ IT OURSELVES. The import needs the cell VALUES of ONE sheet, and SheetJS's workbook reader is far
// more than that: five review rounds of caps around it were each bypassed by another of its amplifiers (its zip writer
// rebuilding a folder tree, CSV format sniffing, sheets x parts lookups, UTF-16 parts hiding <sheet> from our count, one
// part parsed once per sheet alias, quadratic comment insertion, a hyperlink range allocating every address; security
// probe on 40a95c516). So no uploaded workbook reaches XLSX.read. unzipParts walks the zip once, from the central
// directory, refusing anything ambiguous, and inflates only the parts the reader can use, with Node's zlib under a hard
// 20 MB output budget. readXlsx then reads the package rels, the workbook, its rels, ONE worksheet and the shared strings
// that worksheet uses: each part decoded once (UTF-8 only) and scanned once, linearly, by XmlScanner (no regex on part
// text, no recursion, no DTD). Comments, hyperlinks, merges and drawings are never read; styles.xml is read only by readXlsxRows, for the
// number format of the cells a caller asks about (readNumberFormats).
const MAX_ZIP_ENTRIES = 2000
const isZipMagic = (b: ArrayLike<number>): boolean => b[0] === 0x50 && b[1] === 0x4b && b[2] < 9 && b[3] < 9   // SheetJS readSync, case 0x50
const isCfbMagic = (b: ArrayLike<number>): boolean => b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0
// The parts readXlsx can use: the package rels, the top-level xl/ parts (workbook, shared strings), their rels, and the
// worksheets. Everything else (content types, docProps, themes, media, drawings, comments' rels, customXml) is dropped
// before it is inflated. Binary parts (.bin: an .xlsb's workbook and sheets, a macro project) are never kept.
const KEEP_PART = /^(?:_rels\/\.rels|xl\/(?:(?:_rels|worksheets)\/)?[^/]+)$/i
// At most 300 kept parts (a ~295-sheet workbook), refused before any part is inflated, and at most 255 sheets listed.
const MAX_KEPT_PARTS = 300
const MAX_SHEETS = 255
const BINARY_PART = /\.bin$/i
// Real part names are a few dozen bytes; a longer one is refused before any pattern runs on it.
const MAX_PART_NAME_BYTES = 255
// Printable ASCII, no backslash, no empty / '.' / '..' segment.
const SAFE_PART_NAME = /^(?!.*(?:^|\/)\.{0,2}(?:\/|$))[\x20-\x5b\x5d-\x7e]+$/

function hasZip64Extra(buf: Buffer, start: number, len: number): boolean {
  for (let p = start; p <= start + len - 4; p += 4 + buf.readUInt16LE(p + 2)) if (buf.readUInt16LE(p) === 0x0001) return true
  return false
}

// Exported for tests only. The kept parts of `buf` (inflated, non-empty), keyed by lower-cased name, or an ImportReadError.
export function unzipParts(buf: Buffer): Map<string, Buffer> {
  const bad = () => new ImportReadError(ZIP_REFUSED, 'zip_refused')
  // Exactly one end-of-central-directory record, and it must end the file (no trailing bytes, no second candidate).
  let eocd = -1
  for (let i = buf.length - 22; i >= 0 && i >= buf.length - 22 - 0xffff; i--) {
    if (buf.readUInt32LE(i) !== 0x06054b50 || i + 22 + buf.readUInt16LE(i + 20) !== buf.length) continue
    if (eocd >= 0) throw bad()
    eocd = i
  }
  if (eocd < 0) throw bad()
  const count = buf.readUInt16LE(eocd + 10), cdSize = buf.readUInt32LE(eocd + 12), cdStart = buf.readUInt32LE(eocd + 16)
  // One disk, both entry counts equal, no zip64 sentinel, and the central directory runs exactly up to the EOCD (which
  // also leaves no room for a zip64 end record or locator).
  if (buf.readUInt16LE(eocd + 4) !== 0 || buf.readUInt16LE(eocd + 6) !== 0 || buf.readUInt16LE(eocd + 8) !== count) throw bad()
  if (count > MAX_ZIP_ENTRIES || cdStart + cdSize !== eocd) throw bad()
  type Part = { name: string; method: number; csz: number; usz: number; start: number }
  const parts: Part[] = [], spans: [number, number][] = [], names = new Set<string>()
  let p = cdStart
  for (let e = 0; e < count; e++) {
    if (p + 46 > eocd || buf.readUInt32LE(p) !== 0x02014b50) throw bad()
    const flags = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10)
    const csz = buf.readUInt32LE(p + 20), usz = buf.readUInt32LE(p + 24)
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32)
    const local = buf.readUInt32LE(p + 42)
    if (nameLen > MAX_PART_NAME_BYTES) throw bad()
    const nameBytes = buf.subarray(p + 46, p + 46 + nameLen)
    const next = p + 46 + nameLen + extraLen + commentLen
    if (next > eocd || buf.readUInt16LE(p + 34) !== 0 || hasZip64Extra(buf, p + 46 + nameLen, extraLen)) throw bad()
    // Encrypted (bit 0), strong encryption (bit 6), masked headers (bit 13); stored or deflate only; no zip64 sentinels.
    if ((flags & 0x2041) !== 0 || (method !== 0 && method !== 8) || csz === 0xffffffff || usz === 0xffffffff || local === 0xffffffff) throw bad()
    const name = nameBytes.toString('latin1'), isDir = name.endsWith('/')
    if (!SAFE_PART_NAME.test(isDir ? name.slice(0, -1) : name) || names.has(name.toLowerCase())) throw bad()
    names.add(name.toLowerCase())
    // The local header must agree with the central entry: same name and method, not encrypted, and (unless a data
    // descriptor follows, bit 3, which allows zeros) the same sizes. Its data must sit wholly before the central directory.
    if (local + 30 > cdStart || buf.readUInt32LE(local) !== 0x04034b50) throw bad()
    const localFlags = buf.readUInt16LE(local + 6), localCsz = buf.readUInt32LE(local + 18), localUsz = buf.readUInt32LE(local + 22)
    const localName = buf.readUInt16LE(local + 26), localExtra = buf.readUInt16LE(local + 28)
    const start = local + 30 + localName + localExtra, end = start + csz
    if (end > cdStart || (localFlags & 0x2041) !== 0 || buf.readUInt16LE(local + 8) !== method) throw bad()
    if (!buf.subarray(local + 30, local + 30 + localName).equals(nameBytes) || hasZip64Extra(buf, local + 30 + localName, localExtra)) throw bad()
    if ((localCsz !== csz || localUsz !== usz) && !((flags & 0x08) !== 0 && localCsz === 0 && localUsz === 0)) throw bad()
    spans.push([local, end])
    if (!isDir && KEEP_PART.test(name) && !BINARY_PART.test(name)) parts.push({ name, method, csz, usz, start })
    p = next
  }
  if (p !== eocd) throw bad()
  // No two entries may share or overlap bytes (one compressed stream replayed under several names).
  spans.sort((x, y) => x[0] - y[0])
  for (let k = 1; k < spans.length; k++) if (spans[k][0] < spans[k - 1][1]) throw bad()
  if (parts.length > MAX_KEPT_PARTS) throw new ImportReadError(TOO_MANY_SHEETS, 'too_many_sheets')
  // Inflate with a hard cap: zlib stops at maxOutputLength, so no part can grow past what is left of the budget.
  let budget = MAX_UNZIPPED_BYTES
  const out = new Map<string, Buffer>()
  for (const part of parts) {
    if (part.usz > budget) throw new ImportReadError(TOO_BIG, 'unpacked_too_large')
    let data = buf.subarray(part.start, part.start + part.csz)
    if (part.method === 8) {
      try {
        data = inflateRawSync(data, { maxOutputLength: Math.max(budget, 1) })
      } catch (err) {
        throw ((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE' ? new ImportReadError(TOO_BIG, 'unpacked_too_large') : new ImportReadError(UNREADABLE, 'unreadable'))
      }
    }
    if (data.length > budget) throw new ImportReadError(TOO_BIG, 'unpacked_too_large')
    if (data.length !== part.usz) throw bad()   // the declared size must be the real one
    budget -= data.length
    // No real Excel part is UTF-16 (a UTF-16 BOM once hid every <sheet> from a byte-level count: probe result A). Any
    // other non-UTF-8 part is refused as it is decoded (partText).
    if ((data[0] === 0xff && data[1] === 0xfe) || (data[0] === 0xfe && data[1] === 0xff)) throw bad()
    if (data.length > 0) out.set(part.name.toLowerCase(), data)   // names already de-duplicated case-insensitively
  }
  return out
}

const utf8Strict = new TextDecoder('utf-8', { fatal: true })   // drops a UTF-8 BOM
function partText(parts: Map<string, Buffer>, key: string): string | undefined {
  const data = parts.get(key)
  if (data === undefined) return undefined
  let text: string
  try {
    text = utf8Strict.decode(data)
  } catch {
    throw new ImportReadError(ZIP_REFUSED, 'zip_refused')
  }
  if (text.includes('\0')) throw new ImportReadError(ZIP_REFUSED, 'zip_refused')   // UTF-16 without a BOM, or binary junk
  return text
}

// XML character and entity references (&amp; &lt; &gt; &quot; &apos; &#n; &#xn;). Anything else is kept as written.
// Linear: the ';' is looked for within the next 10 characters only.
const NAMED_ENTITIES = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"]])
function decodeEntities(raw: string): string {
  let amp = raw.indexOf('&')
  if (amp < 0) return raw
  let out = '', from = 0
  while (amp >= 0) {
    let semi = -1
    for (let j = amp + 1; j < raw.length && j <= amp + 10; j++) if (raw.charCodeAt(j) === 0x3b) { semi = j; break }
    let ch: string | undefined
    if (semi > amp + 1) {
      const ent = raw.slice(amp + 1, semi)
      if (ent.charCodeAt(0) === 0x23) {
        const hex = ent.charCodeAt(1) === 0x78 || ent.charCodeAt(1) === 0x58
        const digits = ent.slice(hex ? 2 : 1)
        let ok = digits.length > 0
        for (let j = 0; ok && j < digits.length; j++) {
          const d = digits.charCodeAt(j) | 0x20
          ok = (d >= 0x30 && d <= 0x39) || (hex && d >= 0x61 && d <= 0x66)
        }
        const code = ok ? parseInt(digits, hex ? 16 : 10) : 0
        if (code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) ch = String.fromCodePoint(code)
      } else ch = NAMED_ENTITIES.get(ent)
    }
    if (ch === undefined) {
      out += raw.slice(from, amp + 1)
      from = amp + 1
    } else {
      out += raw.slice(from, amp) + ch
      from = semi + 1
    }
    amp = raw.indexOf('&', from)
  }
  return out + raw.slice(from)
}

// Excel writes characters XML cannot hold (CR, control characters) in cell text as _xHHHH_ ('_x005F_' is '_').
const isHexDigit = (c: number): boolean => (c >= 0x30 && c <= 0x39) || ((c | 0x20) >= 0x61 && (c | 0x20) <= 0x66)
function decodeXEscapes(text: string): string {
  let at = text.indexOf('_x')
  if (at < 0) return text
  let out = '', from = 0
  while (at >= 0) {
    if (text.charCodeAt(at + 6) === 0x5f && isHexDigit(text.charCodeAt(at + 2)) && isHexDigit(text.charCodeAt(at + 3))
      && isHexDigit(text.charCodeAt(at + 4)) && isHexDigit(text.charCodeAt(at + 5))) {
      out += text.slice(from, at) + String.fromCharCode(parseInt(text.slice(at + 2, at + 6), 16))
      from = at + 7
      at = text.indexOf('_x', from)
    } else at = text.indexOf('_x', at + 1)
  }
  return out + text.slice(from)
}

// A minimal pull scanner for the SpreadsheetML parts readXlsx reads. next() moves to the next markup token; the text
// before it is gap(). Every character is visited a bounded number of times: indexOf jumps between tokens, one pass inside
// each tag (quote-aware), and attr() re-reads only the current tag. A DTD (<!DOCTYPE) or a malformed tag is UNREADABLE,
// so there is no entity expansion. Element and attribute names are matched by local name (any namespace prefix).
const OPEN = 1, CLOSE = 2, EMPTY = 3, CDATA = 4, OTHER = 5
const malformed = () => new ImportReadError(UNREADABLE, 'unreadable')
class XmlScanner {
  kind = 0
  cdata = ''
  private pos = 0
  private gapFrom = 0
  private gapTo = 0
  private localFrom = 0
  private nameTo = 0
  private attrFrom = 0
  private attrTo = 0
  constructor(private readonly s: string) {}

  next(): boolean {
    const s = this.s
    const lt = s.indexOf('<', this.pos)
    this.gapFrom = this.pos
    this.gapTo = lt < 0 ? s.length : lt
    this.localFrom = this.nameTo = 0
    if (lt < 0) {
      this.pos = s.length
      return false
    }
    const c1 = s.charCodeAt(lt + 1)
    if (c1 === 0x3f) return this.skip(s.indexOf('?>', lt + 2), 2)   // <?xml ...?> and processing instructions
    if (c1 === 0x21) {
      if (s.startsWith('!--', lt + 1)) return this.skip(s.indexOf('-->', lt + 4), 3)
      if (!s.startsWith('![CDATA[', lt + 1)) throw malformed()      // <!DOCTYPE ...>: no real part has one
      const end = s.indexOf(']]>', lt + 9)
      if (end < 0) throw malformed()
      this.cdata = s.slice(lt + 9, end)
      this.kind = CDATA
      this.pos = end + 3
      return true
    }
    const close = c1 === 0x2f
    let i = close ? lt + 2 : lt + 1
    let localFrom = i
    for (; i < s.length; i++) {
      const c = s.charCodeAt(i)
      if (c <= 0x20 || c === 0x2f || c === 0x3e || c === 0x3c) break
      if (c === 0x3a) localFrom = i + 1
    }
    if (localFrom >= i) throw malformed()   // no name, or 'prefix:' with no local name
    this.localFrom = localFrom
    this.nameTo = i
    this.attrFrom = i
    let quote = 0
    for (; i < s.length; i++) {
      const c = s.charCodeAt(i)
      if (quote !== 0) { if (c === quote) quote = 0 }
      else if (c === 0x22 || c === 0x27) quote = c
      else if (c === 0x3e) break
      else if (c === 0x3c) throw malformed()
    }
    if (i >= s.length) throw malformed()
    const empty = !close && s.charCodeAt(i - 1) === 0x2f
    this.attrTo = empty ? i - 1 : i
    this.kind = close ? CLOSE : empty ? EMPTY : OPEN
    this.pos = i + 1
    return true
  }

  private skip(end: number, len: number): boolean {
    if (end < 0) throw malformed()
    this.kind = OTHER
    this.pos = end + len
    return true
  }

  /** The current tag's local name is `local` (false for text-like tokens). */
  is(local: string): boolean {
    return this.nameTo - this.localFrom === local.length && this.s.startsWith(local, this.localFrom)
  }

  /** The text between the previous token and this one, entity-decoded. */
  gap(): string {
    return decodeEntities(this.s.slice(this.gapFrom, this.gapTo))
  }

  /** The entity-decoded value of the current tag's attribute `want` (prefixed: 'x:want' for any prefix x; else exactly 'want'). */
  attr(want: string, prefixed = false): string | undefined {
    const s = this.s, end = this.attrTo
    let i = this.attrFrom
    for (;;) {
      while (i < end && s.charCodeAt(i) <= 0x20) i++
      if (i >= end) return undefined
      const nameFrom = i
      let localFrom = i
      for (; i < end; i++) {
        const c = s.charCodeAt(i)
        if (c <= 0x20 || c === 0x3d) break
        if (c === 0x3a) localFrom = i + 1
      }
      const nameTo = i
      while (i < end && s.charCodeAt(i) <= 0x20) i++
      if (i >= end || s.charCodeAt(i) !== 0x3d) throw malformed()
      i++
      while (i < end && s.charCodeAt(i) <= 0x20) i++
      const quote = s.charCodeAt(i)
      if (i >= end || (quote !== 0x22 && quote !== 0x27)) throw malformed()
      let close = i + 1
      while (close < end && s.charCodeAt(close) !== quote) close++
      if (close >= end) throw malformed()
      if (nameTo - localFrom === want.length && (localFrom > nameFrom) === prefixed && s.startsWith(want, localFrom)) {
        return decodeEntities(s.slice(i + 1, close))
      }
      i = close + 1
    }
  }
}
const isElement = (sc: XmlScanner): boolean => sc.kind === OPEN || sc.kind === EMPTY

// A relationship target, resolved against the folder of the part that owns the rels ('' for the package), as a lower-
// cased part key; null if it climbs out of the package.
function resolveTarget(baseDir: string, target: string): string | null {
  let t = target
  try {
    t = decodeURIComponent(target)
  } catch {
    // not percent-encoded: use it as written
  }
  const out: string[] = []
  for (const seg of (t.startsWith('/') ? t.slice(1) : baseDir + t).split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg !== '..') out.push(seg)
    else if (out.pop() === undefined) return null
  }
  return out.join('/').toLowerCase()
}
const relsOf = (key: string): string => {
  const slash = key.lastIndexOf('/') + 1
  return `${key.slice(0, slash)}_rels/${key.slice(slash)}.rels`
}
const hasType = (type: string | undefined, kind: string): boolean => type !== undefined && type.endsWith(`/${kind}`)

type Workbook = { listed: number; sheets: { name: string; key: string }[]; sharedStrings: string; styles: string; date1904: boolean }
// The workbook (the package's officeDocument relationship, else xl/workbook.xml), its <sheet> list (capped), and the
// worksheet part of each sheet. Only worksheet relationships whose part exists are kept: a chart or dialog sheet, an
// external or missing target is not offered. The rels are scanned once and only the sheets' ids are remembered. The same
// single scan of the workbook reads <workbookPr date1904>: the epoch of the date serials in the cells (xsd:boolean).
function openWorkbook(parts: Map<string, Buffer>): Workbook {
  let wbKey: string | null = 'xl/workbook.xml'
  const pkg = partText(parts, '_rels/.rels')
  if (pkg !== undefined) {
    for (const sc = new XmlScanner(pkg); sc.next();) {
      if (!isElement(sc) || !sc.is('Relationship') || sc.attr('TargetMode') === 'External' || !hasType(sc.attr('Type'), 'officeDocument')) continue
      const target = sc.attr('Target')
      wbKey = target === undefined ? null : resolveTarget('', target)
      break
    }
  }
  const wb = wbKey === null ? undefined : partText(parts, wbKey)
  if (wbKey === null || wb === undefined) throw new ImportReadError(UNREADABLE, 'unreadable')
  let listed = 0, date1904 = false
  const entries: { name: string; id: string }[] = []
  for (const sc = new XmlScanner(wb); sc.next();) {
    if (isElement(sc) && sc.is('workbookPr')) {
      const d = sc.attr('date1904')
      date1904 = d === '1' || d === 'true'
      continue
    }
    if (!isElement(sc) || !sc.is('sheet')) continue
    if (++listed > MAX_SHEETS) throw new ImportReadError(TOO_MANY_SHEETS, 'too_many_sheets')
    const name = sc.attr('name'), id = sc.attr('id', true)
    if (name && id) entries.push({ name, id })
  }
  const dir = wbKey.slice(0, wbKey.lastIndexOf('/') + 1)
  const ids = new Set(entries.map((e) => e.id)), targets = new Map<string, string | null>()
  let sharedStrings: string | null = null, styles: string | null = null
  const rels = partText(parts, relsOf(wbKey))
  if (rels !== undefined) {
    for (const sc = new XmlScanner(rels); sc.next();) {
      if (!isElement(sc) || !sc.is('Relationship')) continue
      const type = sc.attr('Type'), id = sc.attr('Id'), target = sc.attr('Target')
      const internal = sc.attr('TargetMode') !== 'External' && target !== undefined
      if (sharedStrings === null && internal && hasType(type, 'sharedStrings')) sharedStrings = resolveTarget(dir, target)
      else if (styles === null && internal && hasType(type, 'styles')) styles = resolveTarget(dir, target)
      else if (id !== undefined && ids.has(id) && !targets.has(id)) targets.set(id, internal && hasType(type, 'worksheet') ? resolveTarget(dir, target) : null)
    }
  }
  const sheets = entries.flatMap(({ name, id }) => {
    const key = targets.get(id)
    return key != null && parts.has(key) ? [{ name, key }] : []
  })
  return { listed, sheets, sharedStrings: sharedStrings ?? `${dir}sharedstrings.xml`, styles: styles ?? `${dir}styles.xml`, date1904 }
}

const MAX_ROW = 1_048_576
const MAX_COL = 16_384
/** 'B12' -> { r: 11, c: 1 }; null unless 1-3 letters (<= XFD) and a row 1..1,048,576. */
function decodeCellRef(ref: string): { r: number; c: number } | null {
  let i = 0, c = 0
  for (; i < ref.length; i++) {
    const ch = ref.charCodeAt(i) & ~0x20
    if (ch < 0x41 || ch > 0x5a) break
    if (i === 3) return null
    c = c * 26 + ch - 0x40
  }
  const r = parsePositive(ref.slice(i), 7)
  if (i === 0 || r === null || r < 1 || r > MAX_ROW || c > MAX_COL) return null
  return { r: r - 1, c: c - 1 }
}
/** Digits only (at most `maxDigits`), as a number; null otherwise. */
function parsePositive(text: string, maxDigits: number): number | null {
  if (text.length === 0 || text.length > maxDigits) return null
  let n = 0
  for (let j = 0; j < text.length; j++) {
    const d = text.charCodeAt(j) - 0x30
    if (d < 0 || d > 9) return null
    n = n * 10 + d
  }
  return n
}
type Box = { s: { r: number; c: number }; e: { r: number; c: number } }
function decodeRangeRef(ref: string): Box | null {
  const colon = ref.indexOf(':')
  const a = decodeCellRef(colon < 0 ? ref : ref.slice(0, colon)), b = colon < 0 ? a : decodeCellRef(ref.slice(colon + 1))
  if (!a || !b) return null
  return { s: { r: Math.min(a.r, b.r), c: Math.min(a.c, b.c) }, e: { r: Math.max(a.r, b.r), c: Math.max(a.c, b.c) } }
}
// The characters of an XML number (Excel writes '53', '1.5', '1.0000000000000001E-2'); Number() alone would also take
// '0x35' or 'Infinity'.
const isNumberText = (text: string): boolean => {
  if (text.length === 0) return false
  for (let j = 0; j < text.length; j++) {
    const ch = text.charCodeAt(j)
    if (!((ch >= 0x30 && ch <= 0x39) || ch === 0x2b || ch === 0x2d || ch === 0x2e || ch === 0x45 || ch === 0x65)) return false
  }
  return true
}

// One worksheet's cells, streamed from <sheetData> only. A value cell is stored while every value cell seen so far fits
// in MAX_SCAN_ROWS x MAX_COLUMNS; past the column cap nothing more is stored but the scan goes on (so a sheet that is both
// too wide and too long still gets the rows message, as before); past the row window the scan stops. '!ref' is the
// dimension tag widened to every value cell seen (stored or not), so readGrid refuses the sheet from the range alone.
// A sheet that would STORE more than limits.maxCells distinct cells is refused ('limit_cells'): rows x columns alone allows a
// dense sheet to hold millions of cell objects inside the unzip budget, each copied again by the caller.
// Shared-string cells are returned for readXlsx to fill in.
function readSheet(xml: string, limits: SheetLimits): { ws: XLSX.WorkSheet; shared: Map<string, number> } {
  const { maxRows, maxColumns, maxCells } = limits
  let stored = 0
  const ws: XLSX.WorkSheet = {}, shared = new Map<string, number>()   // cell -> shared-string index (a cell written twice keeps the last)
  let declared: Box | null = null
  let r0 = Infinity, r1 = -1, c0 = Infinity, c1 = -1   // every value cell seen
  let inData = false, row = -1, col = -1
  // The open <c>: position, type, cached value, formula, inline text.
  let inCell = false, cr = 0, cc = 0, type = 'n', style = 0, v: string | undefined, f = false, inline: string | undefined
  let inIs = false, phonetic = 0, collecting = false, acc = '', over = false, cellOver = false   // over: acc passed the raw cap; cellOver: this cell's text is too long
  // Returns true once the row window is passed (stop reading).
  const finish = (): boolean => {
    inCell = false
    collecting = false
    // v is checked after it is decoded (below): its raw text can be 7x longer than the cell it holds.
    if (cellOver || (inline?.length ?? 0) > CELL_MAX_CHARS) throw cellTooLong(cr, cc)
    const hasValue = type === 'inlineStr' ? inline !== undefined : v !== undefined && (v !== '' || type === 'str')
    if (!hasValue && !f) return false   // an empty (styled) cell
    if (cr < r0) r0 = cr
    if (cr > r1) r1 = cr
    if (cc < c0) c0 = cc
    if (cc > c1) c1 = cc
    if (r1 - r0 + 1 > maxRows) return true
    if (c1 - c0 + 1 > maxColumns) return false
    const key = XLSX.utils.encode_cell({ r: cr, c: cc })
    if (!(key in ws) && ++stored > maxCells) {
      throw new ImportReadError(`This sheet holds more than ${maxCells.toLocaleString('en-US')} filled cells. Keep only the export's columns, or split the export, and retry.`, 'limit_cells')
    }
    let cell: XLSX.CellObject
    if (!hasValue) cell = { t: 'n' }   // a formula with no cached value
    else if (type === 's') {
      const idx = parsePositive(v ?? '', 9)
      if (idx === null) throw malformed()
      cell = { t: 's', v: '' }
      shared.set(key, idx)
    } else if (type === 'inlineStr') cell = { t: 's', v: inline ?? '' }
    else if (type === 'b') cell = { t: 'b', v: v === '1' || v === 'true' }
    else if (type === 'e') cell = { t: 'e', v: 0 }   // #N/A, #REF! ...: readGrid flags it, whatever the code
    else if (type !== 'str' && type !== 'd' && isNumberText(v ?? '') && Number.isFinite(Number(v))) cell = { t: 'n', v: Number(v) }
    else {
      const text = decodeXEscapes(v ?? '')
      if (text.length > CELL_MAX_CHARS) throw cellTooLong(cr, cc)
      cell = { t: 's', v: text }
    }
    if (f) cell.f = ''
    // The style index (xf) of a number (0 included: a cell with no style uses the FIRST xf): readXlsxRows maps it to a number
    // format when a caller asks for the text Excel showed.
    if (cell.t === 'n' && hasValue) cell.s = style
    if (type !== 's' || !hasValue) shared.delete(key)
    ws[key] = cell
    return false
  }
  for (const sc = new XmlScanner(xml); sc.next();) {
    if (collecting && !over) {
      acc += sc.gap()
      if (sc.kind === CDATA) acc += sc.cdata
      if (acc.length > CELL_MAX_RAW) { over = true; cellOver = true; acc = '' }
    }
    const k = sc.kind
    if (k !== OPEN && k !== CLOSE && k !== EMPTY) continue
    if (!inData) {
      if (sc.is('sheetData')) {
        if (k !== OPEN) break
        inData = true
      } else if (sc.is('dimension') && k !== CLOSE && declared === null) {
        const ref = sc.attr('ref')
        declared = ref === undefined ? null : decodeRangeRef(ref)
      }
      continue
    }
    if (sc.is('sheetData')) break
    if (sc.is('row')) {
      if (inCell && finish()) break   // a <c> left open
      if (k === CLOSE) continue
      const at = sc.attr('r')
      if (at === undefined) row++
      else {
        const n = parsePositive(at, 7)
        if (n === null || n < 1 || n > MAX_ROW) throw malformed()
        row = n - 1
      }
      col = -1
      continue
    }
    if (sc.is('c')) {
      if (inCell && finish()) break   // closes this cell, or one left open
      if (k === CLOSE) continue
      const ref = sc.attr('r')
      if (ref === undefined) {
        cr = row = Math.max(row, 0)
        cc = ++col
      } else {
        const at = decodeCellRef(ref)
        if (at === null) throw malformed()
        cr = row = at.r
        cc = col = at.c
      }
      type = sc.attr('t') ?? 'n'
      style = parsePositive(sc.attr('s') ?? '', 9) ?? 0
      v = inline = undefined
      f = inIs = cellOver = false
      phonetic = 0
      inCell = k === OPEN
      continue
    }
    if (!inCell) continue
    if (sc.is('v')) {
      if (k === OPEN) { collecting = true; acc = ''; over = false }
      else if (k === EMPTY) v = ''
      else if (collecting) { v = acc; collecting = false }
    } else if (sc.is('f')) {
      if (k !== CLOSE) f = true
    } else if (sc.is('is')) {
      inIs = k === OPEN
      if (k !== CLOSE) inline ??= ''
    } else if (sc.is('rPh')) {
      if (k === OPEN) phonetic++
      else if (k === CLOSE && phonetic > 0) phonetic--
    } else if (sc.is('t') && inIs && phonetic === 0) {
      if (k === OPEN) { collecting = true; acc = ''; over = false }
      else if (k === CLOSE && collecting) {
        if (!cellOver) inline = (inline ?? '') + decodeXEscapes(acc)
        if ((inline?.length ?? 0) > CELL_MAX_CHARS) cellOver = true
        collecting = false
      }
    }
  }
  if (inCell) finish()
  let box = declared
  if (r1 >= 0) {
    box = box ?? { s: { r: r0, c: c0 }, e: { r: r1, c: c1 } }
    box = { s: { r: Math.min(box.s.r, r0), c: Math.min(box.s.c, c0) }, e: { r: Math.max(box.e.r, r1), c: Math.max(box.e.c, c1) } }
  }
  if (box) ws['!ref'] = XLSX.utils.encode_range(box)
  return { ws, shared }
}

// The shared-string table, scanned once: an <si>'s text is every <t> in it (plain or in <r> runs), not the <rPh>
// phonetic runs. Only the entries the sheet uses are kept (at most one per stored cell), so a huge table costs one
// linear scan, not millions of strings; the scan stops after the last index used. An entry longer than the cell cap is
// returned as null and its text is never built past the cap (the caller refuses the cell that uses it).
function readSharedStrings(xml: string, wanted: Set<number>, last: number): Map<number, string | null> {
  const out = new Map<number, string | null>()
  let i = -1, inSi = false, keep = false, phonetic = 0, collecting = false, text = '', acc = '', over = false, siOver = false
  for (const sc = new XmlScanner(xml); sc.next();) {
    if (collecting && !over) {
      acc += sc.gap()
      if (sc.kind === CDATA) acc += sc.cdata
      if (acc.length > CELL_MAX_RAW) { over = true; siOver = true; acc = '' }
    }
    const k = sc.kind
    if (k !== OPEN && k !== CLOSE && k !== EMPTY) continue
    if (sc.is('si')) {
      if (k === CLOSE) {
        if (inSi && keep) out.set(i, siOver ? null : text)
        inSi = keep = collecting = false
        if (i >= last) break
        continue
      }
      i++
      inSi = k === OPEN
      keep = wanted.has(i)
      text = acc = ''
      phonetic = 0
      siOver = false
      if (k === EMPTY && keep) out.set(i, '')
      if (k === EMPTY && i >= last) break
      continue
    }
    if (!keep) continue
    if (sc.is('rPh')) {
      if (k === OPEN) phonetic++
      else if (k === CLOSE && phonetic > 0) phonetic--
    } else if (sc.is('t') && phonetic === 0) {
      if (k === OPEN) { collecting = true; acc = ''; over = false }
      else if (k === CLOSE && collecting) {
        if (!siOver) text += decodeXEscapes(acc)
        if (text.length > CELL_MAX_CHARS) { siOver = true; text = '' }
        collecting = false
      }
    }
  }
  return out
}

// The row window, column cap and stored-cell cap one worksheet is read under. Client IDs uses the defaults (the cell cap is
// the window's own rows x columns, so it never tightens what that import accepted); another importer (Biometrics) passes
// its own, and every other cap (zip, unzipped bytes, cell length, parts, sheets) stays the same.
export type SheetLimits = { maxRows: number; maxColumns: number; maxCells: number }
const DEFAULT_LIMITS: SheetLimits = { maxRows: MAX_SCAN_ROWS, maxColumns: MAX_COLUMNS, maxCells: MAX_SCAN_ROWS * MAX_COLUMNS }

// Per cell style (xf index): the format CODE Excel showed the cell with, or null when it cannot be resolved from the file (an id
// that is neither defined nor built in, an unparsable id, an over-long code).
type NumberFormats = (string | null)[]
const MAX_XFS = 64_000   // Excel's own limit on cell formats
const MAX_FORMAT_CODE = 255   // Excel's own limit on one format code: a longer one is hostile, and SSF re-scans it per cell
// The built-in formats (ECMA-376 ids), fixed here: SheetJS's own table is process-wide and every workbook it reads writes its custom
// formats into it, so it can never tell a built-in id from one an earlier upload defined.
const BUILT_IN_FORMATS: Record<number, string> = {
  0: 'General', 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 9: '0%', 10: '0.00%', 11: '0.00E+00', 12: '# ?/?', 13: '# ??/??',
  14: 'm/d/yy', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy', 18: 'h:mm AM/PM', 19: 'h:mm:ss AM/PM', 20: 'h:mm', 21: 'h:mm:ss',
  22: 'm/d/yy h:mm', 37: '#,##0 ;(#,##0)', 38: '#,##0 ;[Red](#,##0)', 39: '#,##0.00;(#,##0.00)', 40: '#,##0.00;[Red](#,##0.00)',
  45: 'mm:ss', 46: '[h]:mm:ss', 47: 'mmss.0', 48: '##0.0E+0', 49: '@',
}
// styles.xml, scanned once: <numFmts> (custom codes by id), then the <cellXfs> list in order (<cellStyleXfs> is not the cell's).
function readNumberFormats(xml: string): NumberFormats {
  const custom = new Map<number, string>(), ids: (number | null)[] = []
  // The scan runs to the root's close: a part cut short anywhere (not only inside <cellXfs>) would otherwise read as a partial,
  // shorter list. Only <numFmt> inside <numFmts> defines a format; everything after the first <cellXfs> (dxfs ...) is not a cell's format and is ignored.
  let inXfs = false, xfsDone = false, inFmts = false, closed = false
  for (const sc = new XmlScanner(xml); sc.next();) {
    if (sc.kind === CLOSE) {
      if (sc.is('styleSheet')) closed = true
      else if (sc.is('numFmts')) inFmts = false
      else if (inXfs && sc.is('cellXfs')) { inXfs = false; xfsDone = true }
      continue
    }
    if (!isElement(sc)) continue
    if (sc.is('styleSheet')) { if (sc.kind === EMPTY) closed = true }
    else if (xfsDone) continue
    else if (sc.is('numFmts')) inFmts = sc.kind === OPEN
    else if (inFmts && sc.is('numFmt')) {
      const id = parsePositive(sc.attr('numFmtId') ?? '', 5), code = sc.attr('formatCode')
      if (id !== null && code !== undefined && custom.size < MAX_XFS) custom.set(id, code)
    } else if (sc.is('cellXfs')) { inXfs = sc.kind === OPEN; xfsDone = !inXfs }
    else if (inXfs && sc.is('xf') && ids.length < MAX_XFS) ids.push(parsePositive(sc.attr('numFmtId') ?? '0', 5))
  }
  if (!closed || inXfs) throw new Error('styles part is cut short')   // the caller marks the part unreadable
  return ids.map((id) => {
    if (id === null) return null
    const code = custom.get(id)
    if (code !== undefined) return code.length <= MAX_FORMAT_CODE ? code : null
    return Object.hasOwn(BUILT_IN_FORMATS, id) ? BUILT_IN_FORMATS[id] : null
  })
}

type SheetRead = { sheets: string[]; chosen: string; ws: XLSX.WorkSheet }
type OpenXlsx = { sheets: string[]; read: (name: string) => XLSX.WorkSheet; work: () => number; date1904: boolean; numberFormats: () => NumberFormats | null | 'unreadable' }
// Unzips and lists the workbook (errors here carry no sheet list: nothing can be shown yet). `read` parses ONE sheet within
// the same per-sheet caps as ever; `work` is the XML text (sheet + the shared-string table it needed) scanned so far, which
// lets the auto-pick stop once it has spent a whole unzip budget's worth.
function openXlsx(buf: Buffer, limits: SheetLimits = DEFAULT_LIMITS): OpenXlsx {
  const parts = unzipParts(buf)
  const book = openWorkbook(parts)
  if (book.listed === 0) throw new ImportReadError(NO_WORKSHEET, 'no_worksheet')
  const sheets = book.sheets.map((s) => s.name)
  if (sheets.length === 0) throw new ImportReadError(UNREADABLE, 'unreadable')
  let work = 0
  const read = (chosen: string): XLSX.WorkSheet => {
    const xml = partText(parts, book.sheets[sheets.indexOf(chosen)].key) ?? ''
    work += xml.length
    const { ws, shared } = readSheet(xml, limits)
    if (shared.size > 0) {
      const sst = partText(parts, book.sharedStrings)
      if (sst === undefined) throw new ImportReadError(UNREADABLE, 'unreadable')
      work += sst.length
      const wanted = new Set<number>()
      let last = 0
      for (const [, idx] of shared) { wanted.add(idx); if (idx > last) last = idx }
      const strings = readSharedStrings(sst, wanted, last)
      for (const [key, idx] of shared) {
        const text = strings.get(idx)
        if (text === undefined) throw new ImportReadError(UNREADABLE, 'unreadable')   // an index past the end of the table
        if (text === null) { const at = XLSX.utils.decode_cell(key); throw cellTooLong(at.r, at.c) }
        ;(ws[key] as XLSX.CellObject).v = text
      }
    }
    return ws
  }
  // The number format of every cell style, read once on demand: null when the styles part is absent (every cell is General),
  // 'unreadable' when it is there but cannot be read (what a cell showed is unknown).
  let formats: NumberFormats | null | 'unreadable' | undefined
  const numberFormats = (): NumberFormats | null | 'unreadable' => {
    if (formats === undefined) {
      try {
        const xml = partText(parts, book.styles)
        formats = xml === undefined ? null : readNumberFormats(xml)
      } catch {
        formats = 'unreadable'
      }
    }
    return formats
  }
  return { sheets, read, work: () => work, date1904: book.date1904, numberFormats }
}

// SheetJS's CSV reader, without its format sniffing (final review A2). XLSX.read on CSV TEXT picks a reader from the first
// characters: '<' (also after blank lines or a UTF-8 BOM) goes to the HTML / SpreadsheetML reader, whose merge scan is
// quadratic in cells; 'ID;' to SYLK, 'TABLE' to DIF, '{\rtf' to RTF, 'socialcalc:version:' to SocialCalc. A .csv is
// therefore split here and never handed to XLSX.read. This mirrors xlsx.js dsv_to_sheet_str with raw: true (cells stay
// strings): the separator is guessed from the first 1,024 characters (',' tab ';' '|', most frequent outside quotes,
// ties in that order) or set by a leading "sep=X" line; a quote toggles quoting only in a cell that starts with one;
// a cell wrapped in quotes is unwrapped and '""' becomes '"'; empty cells are not stored but still widen the range;
// parsing stops once `sheetRows` rows are read; cells past MAX_COLUMNS widen the range but are not stored. Linear in
// the text. Exported for tests only.
const GUESS_SEPS: Record<number, string> = { 0x2c: ',', 0x09: '\t', 0x3b: ';', 0x7c: '|' }
const SEP_WEIGHTS: Record<number, number> = { 0x2c: 3, 0x09: 2, 0x3b: 1, 0x7c: 0 }
function guessSep(head: string): string {
  const counts = new Map<number, number>()
  let quoted = false
  for (let i = 0; i < head.length; i++) {
    const cc = head.charCodeAt(i)
    if (cc === 0x22) quoted = !quoted
    else if (!quoted && cc in GUESS_SEPS) counts.set(cc, (counts.get(cc) ?? 0) + 1)
  }
  let best = 0x2c, bestCount = -1
  for (const [cc, n] of counts) if (n > bestCount || (n === bestCount && SEP_WEIGHTS[cc] > SEP_WEIGHTS[best])) { best = cc; bestCount = n }
  return GUESS_SEPS[best]
}
export function csvToSheet(input: string, sheetRows: number): XLSX.WorkSheet {
  let str = input, sep: string
  if (str.startsWith('sep=') && str.charCodeAt(5) === 13 && str.charCodeAt(6) === 10) { sep = str.charAt(4); str = str.slice(7) }
  else if (str.startsWith('sep=') && (str.charCodeAt(5) === 13 || str.charCodeAt(5) === 10)) { sep = str.charAt(4); str = str.slice(6) }
  else sep = guessSep(str.slice(0, 1024))
  const ws: XLSX.WorkSheet = {}
  const range = { s: { c: 0, r: 0 }, e: { c: 0, r: 0 } }
  const sepcc = sep.charCodeAt(0)
  let R = 0, C = 0, start = 0, end = 0, quoted = false, cc = 0, startcc = str.charCodeAt(0)
  const finishCell = (): boolean => {
    // Past the column cap a cell is not stored (readGrid refuses the sheet from the range alone), so one 5 MB row
    // costs a scan, not millions of cell objects.
    if (C < MAX_COLUMNS) {
      // Quotes at most double the text ('""' for '"'), so a raw cell this long decodes to more than the cap: refused before
      // the unquoting copies it.
      if (end - start > 2 * CELL_MAX_CHARS + 4) throw cellTooLong(R, C)
      let v = str.slice(start, end)
      if (v.endsWith('\r')) v = v.slice(0, -1)
      if (v.charAt(0) === '"' && v.charAt(v.length - 1) === '"') v = v.slice(1, -1).replace(/""/g, '"')
      if (v.length > CELL_MAX_CHARS) throw cellTooLong(R, C)
      if (v.length > 0) ws[XLSX.utils.encode_cell({ c: C, r: R })] = { t: 's', v }
    }
    start = end + 1; startcc = str.charCodeAt(start)
    if (range.e.c < C) range.e.c = C
    if (range.e.r < R) range.e.r = R
    if (cc === sepcc) ++C
    else { C = 0; ++R; if (sheetRows <= R) return true }
    return false
  }
  for (; end < str.length; ++end) {
    cc = str.charCodeAt(end)
    if (cc === 0x22) { if (startcc === 0x22) quoted = !quoted; continue }
    if (cc === 0x0d) {
      if (quoted) continue
      if (str.charCodeAt(end + 1) === 0x0a) ++end
    } else if (cc !== sepcc && cc !== 0x0a) continue
    if (!quoted && finishCell()) break
  }
  if (end - start > 0) finishCell()
  ws['!ref'] = XLSX.utils.encode_range(range)
  return ws
}

// SheetJS also sniffs a CSV's decoded TEXT (as UTF-8 bytes) and would route these leads to a binary reader (zip, CFB,
// raw BIFF, Lotus WK*, dBASE). csvToSheet never calls it, but such a "CSV" is still a workbook (or binary junk) saved
// under the wrong name, so it is refused with a message that says so.
const DBF_VERSIONS = [0x02, 0x03, 0x30, 0x31, 0x83, 0x8b, 0x8c, 0xf5]   // SheetJS DBF_SUPPORTED_VERSIONS
function routesToBinaryReader(n: Uint8Array): boolean {
  return isZipMagic(n) || isCfbMagic(n) || (n[0] === 0x09 && n[1] <= 0x08) || ((n[0] === 0x00 || n[0] === 0xff) && n[1] === 0x00)
    || [0x03, 0x83, 0x8b, 0x8c].includes(n[0]) || (DBF_VERSIONS.includes(n[0]) && n[2] <= 12 && n[3] <= 31)
}

function readCsv(buf: Buffer, sheet: string | undefined): SheetRead {
  // A zip (or other workbook) under a .csv name is refused outright, never parsed. The check runs on the DECODED text as
  // UTF-8 bytes, which is what SheetJS would sniff (UTF-16 input can decode into a signature the raw bytes lack); raw zip
  // bytes decode to the same 'PK' lead in UTF-8 and windows-1252 alike.
  const text = decodeCsv(buf)
  if (routesToBinaryReader(Buffer.from(text.slice(0, 8), 'utf8'))) throw new ImportReadError(NOT_CSV, 'not_csv')
  if (sheet && sheet !== 'Sheet1') throw new ImportReadError(SHEET_NOT_FOUND, 'sheet_not_found')
  return { sheets: ['Sheet1'], chosen: 'Sheet1', ws: csvToSheet(text, PARSE_ROWS) }
}

export function readGrid(buf: Buffer, filename: string, sheet?: string): Grid {
  if (buf.length > IMPORT_MAX_BYTES) throw new ImportReadError('The file is larger than 5 MB. Split it and import each part.', 'file_too_large')
  const ext = filename.toLowerCase().split('.').pop()
  if (ext !== 'csv' && ext !== 'xlsx' && ext !== 'xls') throw new ImportReadError('Upload a .csv or .xlsx file.', 'bad_extension')
  // A legacy .xls (or a password-protected .xlsx) is a CFB container. SheetJS's CFB reader follows a FAT chain that
  // loops back on itself forever (a 2.5 KB file exhausted a 300 MB heap), so CFB is refused whatever the file is called.
  if (isCfbMagic(buf)) throw new ImportReadError(OLD_WORKBOOK, 'old_workbook')
  // .xlsx (or an .xlsx saved under an .xls name): only a zip. Both readers bound the work BEFORE allocation (a tiny
  // workbook can declare A1:ZZ1048576; Codex plan review P2-7): up to 60 title/blank rows above the header, the 1,000
  // data rows, and one more to detect overflow.
  if (ext !== 'csv' && !isZipMagic(buf)) throw (ext === 'xls' ? new ImportReadError(OLD_WORKBOOK, 'old_workbook') : new ImportReadError(UNREADABLE, 'unreadable'))
  if (ext === 'csv') {
    // A CSV is one sheet: nothing to pick, so its errors carry no sheet list.
    try {
      const read = readCsv(buf, sheet)
      return gridFromSheet(read.sheets, read.chosen, read.ws)
    } catch (e) {
      if (e instanceof ImportReadError) throw e
      throw new ImportReadError(UNREADABLE, 'unreadable')
    }
  }
  let book: OpenXlsx
  try {
    book = openXlsx(buf)
  } catch (e) {
    if (e instanceof ImportReadError) throw e
    throw new ImportReadError(UNREADABLE, 'unreadable')
  }
  const { sheets } = book
  const tryOne = (name: string): Grid => {
    try {
      return gridFromSheet(sheets, name, book.read(name))
    } catch (e) {
      throw withSheets(e, sheets, name)
    }
  }
  if (sheet) {
    if (!sheets.includes(sheet)) throw withSheets(new ImportReadError(SHEET_NOT_FOUND, 'sheet_not_found'), sheets, sheets[0])
    return tryOne(sheet)   // a chosen sheet that fails shows its own error: never replaced by another sheet
  }
  // No sheet chosen: the first sheet with a header row that passes the row/column caps (a blank or cover-page first sheet
  // must not hide the client sheet behind it). Each attempt stays within the per-sheet caps, scanning stops at the first
  // sheet that qualifies, and it also stops once a whole unzip budget of XML has been scanned (the shared-string table is
  // rescanned per attempt, so up to 255 sheets must not multiply it). When nothing qualifies the FIRST sheet's error is
  // returned with the list, and the picker takes over.
  let firstError: ImportReadError | null = null
  for (const name of sheets) {
    if (firstError && book.work() > MAX_UNZIPPED_BYTES) break
    try {
      return tryOne(name)
    } catch (e) {
      firstError ??= e as ImportReadError
    }
  }
  throw firstError!
}

function withSheets(e: unknown, sheets: string[], sheet: string): ImportReadError {
  const err = e instanceof ImportReadError ? e : new ImportReadError(UNREADABLE, 'unreadable')
  err.sheets ??= sheets
  err.sheet ??= sheet
  return err
}

// The window checks and the header scan for ONE parsed sheet. Throws ImportReadError (fixed sentences).
function gridFromSheet(sheets: string[], chosen: string, ws: XLSX.WorkSheet): Grid {
  const declared = XLSX.utils.decode_range(ws['!ref'] ?? 'A1:A1')
  // Cells can sit OUTSIDE the declared '!ref' (a hand-written or generated sheet whose dimension tag is stale); the range
  // is widened to the cells actually stored, so nothing is silently skipped. Bounded by the readers' caps.
  const range = { s: { ...declared.s }, e: { ...declared.e } }
  for (const key of Object.keys(ws)) {
    if (key.charCodeAt(0) === 33) continue   // '!ref'
    const at = XLSX.utils.decode_cell(key)
    range.s.r = Math.min(range.s.r, at.r); range.s.c = Math.min(range.s.c, at.c)
    range.e.r = Math.max(range.e.r, at.r); range.e.c = Math.max(range.e.c, at.c)
  }
  // Both readers stop one row past the window, and the .xlsx range also covers the dimension tag and every value cell seen
  // (stored or not). Data past the window cannot be seen, so a sheet whose range extends past it is refused rather than
  // read short; the same for columns (never clamp silently). Both checks run BEFORE any per-row array is allocated.
  // Messages are fixed sentences the action passes through.
  if (range.e.r - range.s.r + 1 > MAX_SCAN_ROWS) throw new ImportReadError('This sheet runs past row 1,062. Delete the unused rows below your data (or save it as .csv) and retry.', 'window_rows')
  if (range.e.c - range.s.c + 1 > MAX_COLUMNS) throw new ImportReadError('This sheet has more than 50 columns. Keep only the client columns and retry.', 'window_columns')
  const all: GridCell[][] = []
  for (let r = range.s.r; r <= range.e.r; r++) {
    const row: GridCell[] = []
    for (let c = range.s.c; c <= range.e.c; c++) {
      const cell = ws[XLSX.utils.encode_cell({ r, c })] as XLSX.CellObject | undefined
      if (!cell) row.push(null)
      // An Excel error value (#N/A, #REF! ...) is stored as a small error CODE in v (42, 23 ...): never let it pass as a
      // number. Flagged like an uncalculated formula, which parseRows already turns into a row error.
      else if (cell.t === 'e') row.push({ formulaWithoutValue: true })
      // A formula with no cached value has no v. One whose cached value is 0 is flagged too: 0 is never a valid Client ID or
      // group name, and SheetJS-era files read an uncalculated formula as 0 (Fable plan review F1).
      else if (cell.f != null && (cell.v === undefined || cell.v === 0)) row.push({ formulaWithoutValue: true })
      else if (typeof cell.v === 'number') row.push(cell.v)
      else row.push(cell.v == null ? null : String(cell.v))
    }
    all.push(row)
  }
  const filled = (row: GridCell[]) => row.filter((c) => c != null && String(typeof c === 'object' ? 'f' : c).trim() !== '').length
  const localHeader = all.findIndex((row) => filled(row) >= 2)
  if (localHeader < 0) throw new ImportReadError('No header row found. The file needs a row of column names.', 'no_header')
  const headers = all[localHeader].map((c) => (c == null || typeof c === 'object' ? '' : String(c).trim()))
  // Fully blank lines are not rows; each kept row remembers its 1-based sheet row (range.s.r is the first sheet row).
  const kept = all.map((cells, i) => ({ cells, sheetRow: range.s.r + i + 1 })).slice(localHeader + 1).filter((r) => filled(r.cells) > 0)
  if (kept.length > IMPORT_MAX_ROWS) throw new ImportReadError('The file has more than 1,000 rows. Split it and import each part.', 'too_many_rows')
  // headerRowIndex is the header's 0-based SHEET row (the preview shows it), not its index among the rows read.
  return { sheets, sheet: chosen, headerRowIndex: range.s.r + localHeader, headers, rows: kept.map((r) => r.cells), rowNumbers: kept.map((r) => r.sheetRow) }
}

// A cell as another importer sees it: text, a number (dates arrive as Excel serial numbers: styles are never read), or empty.
export type XlsxCell = string | number | null

// The FIRST worksheet of an .xlsx as rows of cell values, through the same bounded reader as readGrid (own zip walk under a
// hard unzip budget, own XML scanner, cell length cap), under the caller's row window and column cap. A sheet whose cells
// span more rows or columns than the caps is refused, never read short. Fully blank rows are dropped; each row starts at
// the sheet's first used column. Throws ImportReadError (fixed sentences). The caller checks the file size first.
// `date1904` is the workbook's date system: true when its date serials count from 1904-01-01 (Excel for Mac's old default),
// so the caller can convert a serial correctly (1,462 days apart from the 1900 system).
//
// `shownText(row, col)` (row and col index `rows`) is the text Excel displayed for a NUMBER cell that carries a number format
// (a "00000" format shows 123 as "00123"): undefined for a text cell, an empty cell or a General number (use the cell as is);
// null when the cell has a format but it cannot be read from the file, so what was displayed is unknown.
export function readXlsxRows(
  buf: Buffer,
  limits: SheetLimits,
): { rows: XlsxCell[][]; date1904: boolean; shownText: (row: number, col: number) => string | null | undefined } {
  // Old .xls and password-protected workbooks are CFB containers, refused whatever they are called (see readGrid).
  if (isCfbMagic(buf)) throw new ImportReadError(OLD_WORKBOOK, 'old_workbook')
  if (!isZipMagic(buf)) throw new ImportReadError(UNREADABLE, 'unreadable')
  let ws: XLSX.WorkSheet, date1904: boolean, numberFormats: () => NumberFormats | null | 'unreadable'
  try {
    const book = openXlsx(buf, limits)
    date1904 = book.date1904
    numberFormats = book.numberFormats
    ws = book.read(book.sheets[0])
  } catch (e) {
    if (e instanceof ImportReadError) throw e
    throw new ImportReadError(UNREADABLE, 'unreadable')
  }
  const declared = XLSX.utils.decode_range(ws['!ref'] ?? 'A1:A1')
  const range = { s: { ...declared.s }, e: { ...declared.e } }
  for (const key of Object.keys(ws)) {
    if (key.charCodeAt(0) === 33) continue   // '!ref'
    const at = XLSX.utils.decode_cell(key)
    range.s.r = Math.min(range.s.r, at.r); range.s.c = Math.min(range.s.c, at.c)
    range.e.r = Math.max(range.e.r, at.r); range.e.c = Math.max(range.e.c, at.c)
  }
  if (range.e.r - range.s.r + 1 > limits.maxRows) throw new ImportReadError(`This sheet has more than ${limits.maxRows.toLocaleString('en-US')} rows. Split the export and upload each part.`, 'limit_rows')
  if (range.e.c - range.s.c + 1 > limits.maxColumns) throw new ImportReadError(`This sheet has more than ${limits.maxColumns} columns. Keep only the export's columns and retry.`, 'limit_columns')
  const rows: XlsxCell[][] = [], sheetRows: number[] = []
  for (let r = range.s.r; r <= range.e.r; r++) {
    const row: XlsxCell[] = []
    let any = false
    for (let c = range.s.c; c <= range.e.c; c++) {
      const cell = ws[XLSX.utils.encode_cell({ r, c })] as XLSX.CellObject | undefined
      let out: XlsxCell = null
      // An error value (#N/A ...) or an uncalculated formula carries no usable value: empty.
      if (cell && cell.t !== 'e' && cell.v != null) out = typeof cell.v === 'number' ? cell.v : String(cell.v)
      if (out !== null && String(out).trim() !== '') any = true
      row.push(out)
    }
    if (any) { rows.push(row); sheetRows.push(r) }
  }
  const shownText = (row: number, col: number): string | null | undefined => {
    const cell = ws[XLSX.utils.encode_cell({ r: sheetRows[row], c: range.s.c + col })] as XLSX.CellObject | undefined
    if (!cell || cell.t !== 'n' || typeof cell.v !== 'number') return undefined
    const style = typeof cell.s === 'number' ? cell.s : 0
    const formats = numberFormats()
    if (formats === 'unreadable') return null
    const format = formats?.[style]
    // No styles part or no first xf: an unstyled cell is General. A styled one whose format is missing is unknown.
    if (format === undefined) return style === 0 ? undefined : null
    if (format === null) return null
    if (format === 'General') return undefined
    try {
      const shown = XLSX.SSF.format(format, cell.v)
      return typeof shown === 'string' && shown.length <= CELL_MAX_CHARS ? shown : null
    } catch {
      return null
    }
  }
  return { rows, date1904, shownText }
}

// True when the first bytes of an upload named .csv are really a workbook or other binary format (zip / .xlsx, CFB / .xls,
// raw BIFF, Lotus, dBASE): the same sniff readGrid applies to a .csv. Run on the raw bytes (CFB) and on the decoded text as
// UTF-8 (a UTF-16 file can decode into a signature its raw bytes lack). Reads only the first bytes.
export function csvIsBinaryWorkbook(buf: Uint8Array): boolean {
  const head = Buffer.from(buf.buffer, buf.byteOffset, Math.min(buf.byteLength, 16))
  return isCfbMagic(head) || routesToBinaryReader(Buffer.from(decodeCsv(head).slice(0, 8), 'utf8'))
}
