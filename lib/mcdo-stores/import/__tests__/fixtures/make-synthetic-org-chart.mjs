// Builds the SYNTHETIC McDonald's org-chart workbook the importer tests parse,
// and the oracle those tests compare the parser against.
//
//   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
//     lib/mcdo-stores/import/__tests__/fixtures/make-synthetic-org-chart.mjs [--expected]
//
// (no flag: write the workbook; --expected: also write the oracle - see below)
//
// Why it exists: the real quarterly org chart carries real store-manager names,
// phones and emails, which must never sit in the repo. This workbook keeps the
// real SHAPE (14 tabs, merged cells, OM/OC separator rows, quirky cells, number
// vs text phones, typo'd domains) and the real business data (store codes, store
// names, regions, PCs), and replaces every person with made-up values:
//
//   * names  - invented syllable words, never a real-looking name
//   * phones - 0900 000 xxxx (a block nobody owns), keeping each cell's digit
//              count, separators and number-vs-text type
//   * emails - invented local part, then the tag +synthetic, then the company domain
//              the real cell had (typo'd domains included): the lint:pii guard excuses
//              an address only when its local part ENDS in +synthetic
//
// Everything is derived from org-chart-structure.json (the layout) and a hash of
// (tab, cell, token), so the output is byte-identical on every run. Edit the
// structure file to add a quirk; never paste a real contact into it.
//
// `--expected` runs the REAL parser (lib/mcdo-stores/import/parse-xlsx.ts) over the
// workbook and writes expected-synthetic.json - the oracle parse-xlsx.test.ts
// checks the parser against. Rerun it whenever the structure file or the parser's
// intended output changes, and review the diff.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { register } from 'node:module'
import * as XLSX from 'xlsx'

const HERE = dirname(fileURLToPath(import.meta.url))
export const STRUCTURE_FILE = resolve(HERE, 'org-chart-structure.json')
export const WORKBOOK_FILE = resolve(HERE, 'synthetic-org-chart.xlsx')
export const EXPECTED_FILE = resolve(HERE, 'expected-synthetic.json')

// ---- deterministic pseudo-randomness ---------------------------------------

function hash32(text) {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

function rng(seedText) {
  let a = hash32(seedText)
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ---- made-up words ----------------------------------------------------------
// Onsets and vowels are chosen so the result reads as an invented word, not as a
// Filipino or English name ("Zhovek", "Quvrathk"): two or three syllables.
const ONSETS = ['zh', 'kv', 'qu', 'vr', 'th', 'wy', 'jx', 'zy', 'kh', 'tv']
const VOWELS = ['a', 'e', 'o', 'u', 'i']
const CODAS = ['k', 'x', 'v', 'th', 'zz', 'm', 'rg', 'lt']

function pseudoWord(next, kind) {
  if (kind === 'X' || kind === 'x') {
    const letter = 'QXZVKWJ'[Math.floor(next() * 7)]
    return kind === 'X' ? letter : letter.toLowerCase()
  }
  const syllables = next() < 0.6 ? 2 : 3
  let word = ''
  for (let i = 0; i < syllables; i++) {
    word += ONSETS[Math.floor(next() * ONSETS.length)] + VOWELS[Math.floor(next() * VOWELS.length)]
  }
  word += CODAS[Math.floor(next() * CODAS.length)]
  if (kind === 'XX') return word.toUpperCase()
  if (kind === 'Xx') return word[0].toUpperCase() + word.slice(1)
  return word
}

// A phone with the pattern's digit count: 0900 000 xxxx. A 10-digit number drops
// the leading 0, exactly as a phone saved as an Excel number does.
function pseudoPhone(next, pattern) {
  const digits = (pattern.match(/9/g) ?? []).length
  const serial = String(Math.floor(next() * 10000)).padStart(4, '0')
  let body = '0900000' + serial
  if (digits > body.length) body += '0'.repeat(digits - body.length)
  else if (digits < body.length) body = body.slice(body.length - digits).replace(/^0/, '9')
  let i = 0
  return pattern.replace(/9/g, () => body[i++])
}

const TOKEN = /\{(Xx|XX|xx|X|x)\}|\{ph:([^}]*)\}/g

// Every address gets the +synthetic tag AFTER its local part is generated (so the hash stream is
// untouched). An '@' counts as an address only when a dotted domain follows it - a store name that
// merely contains an '@' (a "F@st..." brand spelling) is left alone. The tag goes before the '@',
// whatever the domain is, typo'd ones included.
const ADDRESS_AT = /@(?=[A-Za-z0-9-]+\.)/g

function render(template, seed) {
  const next = rng(seed)
  return template
    .replace(TOKEN, (_, word, phone) => (phone !== undefined ? pseudoPhone(next, phone) : pseudoWord(next, word)))
    .replace(ADDRESS_AT, () => '+synthetic@')
}

// ---- workbook ---------------------------------------------------------------

export function loadStructure() {
  return JSON.parse(readFileSync(STRUCTURE_FILE, 'utf8'))
}

export function buildWorkbook(structure = loadStructure()) {
  const wb = XLSX.utils.book_new()
  // No author, company or timestamps: the file must hold nothing but the grid.
  wb.Props = { Title: 'Synthetic org chart', Author: 'make-synthetic-org-chart.mjs', CreatedDate: new Date(0), ModifiedDate: new Date(0) }
  for (const sheet of structure.sheets) {
    const ws = {}
    for (const [rowNumber, cells] of sheet.rows) {
      for (const [col, spec] of Object.entries(cells)) {
        const addr = `${col}${rowNumber}`
        const seed = `${sheet.name}!${addr}`
        if (typeof spec === 'number') ws[addr] = { t: 'n', v: spec }
        else if (Array.isArray(spec)) ws[addr] = { t: 'n', v: Number(render(spec[1], seed).replace(/\D/g, '')) }
        else ws[addr] = { t: 's', v: render(spec, seed) }
      }
    }
    ws['!ref'] = sheet.ref
    ws['!merges'] = sheet.merges.map((m) => XLSX.utils.decode_range(m))
    XLSX.utils.book_append_sheet(wb, ws, sheet.name)
  }
  return wb
}

export function buildWorkbookBuffer(structure) {
  return XLSX.write(buildWorkbook(structure), { type: 'buffer', bookType: 'xlsx' })
}

// ---- oracle -----------------------------------------------------------------

// Node strips the types of the parser's .ts files itself; only its extensionless
// relative imports ('./normalize') need a hint, so teach Node to try '.ts'.
const RESOLVE_HOOK = `
export async function resolve(specifier, context, next) {
  try { return await next(specifier, context) } catch (error) {
    if (specifier.startsWith('.') && !/\\.[cm]?[jt]s$/.test(specifier)) return next(specifier + '.ts', context)
    throw error
  }
}`

export async function parseWithRealParser(buffer) {
  register('data:text/javascript,' + encodeURIComponent(RESOLVE_HOOK), import.meta.url)
  const parserUrl = pathToFileURL(resolve(HERE, '../../parse-xlsx.ts')).href
  const { parseOrgChartXlsx } = await import(parserUrl)
  return parseOrgChartXlsx(buffer)
}

async function main() {
  const buffer = buildWorkbookBuffer()
  writeFileSync(WORKBOOK_FILE, buffer)
  console.log(`wrote ${WORKBOOK_FILE} (${buffer.length} bytes)`)
  if (process.argv.includes('--expected')) {
    const { rows } = await parseWithRealParser(buffer)
    writeFileSync(EXPECTED_FILE, JSON.stringify(rows, null, 2) + '\n')
    console.log(`wrote ${EXPECTED_FILE} (${rows.length} rows)`)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
