// Pure parser + matcher for the proposal import (CSV / xlsx): a file of
// "store -> SA" moves becomes a preview ({matched, attention, rejected}) and,
// once the user has settled the attention rows, the `p_rows` jsonb payload for
// `sa_territory_import_rows`. No clock, no network. Parsing reuses the repo's
// existing libraries (papaparse, xlsx) as lib/mcdo-stores/import does.

import Papa from 'papaparse'
import * as XLSX from 'xlsx'
import { rankCandidates, type StoreLite } from '@/lib/mcdo-stores/match'
import type { ClassifiedStore } from './types'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** One row of the `p_rows` payload: exactly one of `employee_id` / `label` is set. */
export interface SaTerritoryImportRow {
  detachment_id: string
  employee_id: string | null
  label: string | null
}
export type SaTerritoryImportRows = SaTerritoryImportRow[]

/** A data row as read from the file. `row` is the 1-based sheet row (header included in the count). */
export interface ImportFileRow {
  row: number
  storeCode: string | null
  storeName: string | null
  saName: string | null
}

export interface ImportGridResult {
  rows: ImportFileRow[]
  /** Set when the file cannot be used at all (unreadable, or a required column is missing). */
  error: string | null
}

/** A store the file may refer to, with the reason (if any) it cannot take a proposal row. */
export interface ImportStoreRef {
  detachmentId: string
  storeCode: string | null
  name: string
  /** Non-null for a needs-review store (refused by the database). */
  needsReviewReason: string | null
  /** Non-null for a store outside the eligible set (closed, terminated, other client). */
  ineligibleReason: string | null
  /**
   * The one SA a row naming them would leave unchanged: the SA who covers the store today (clean state). Null when nobody
   * does (no SA, TBD label, needs review) AND when the selected proposal already holds a saved move for the store: that
   * row must still be replaced by the sheet, so naming the current SA there is a change, not a no-op (R2-B1).
   */
  currentEmployeeId: string | null
}

/** An active SA (`employee_type = 'sa'`, not inactive) a row may name. */
export interface ImportSa {
  employeeId: string
  name: string
}

export interface ImportContext {
  stores: readonly ImportStoreRef[]
  sas: readonly ImportSa[]
}

export interface ImportStoreChoice {
  detachmentId: string
  name: string
  storeCode: string | null
  /** Why this store cannot be a target (needs review / ineligible); null when usable. */
  blockedReason: string | null
  /** The SA who covers it today, so a row naming that same SA is recognised as "no change". */
  currentEmployeeId: string | null
}

export interface ImportMatchedRow {
  row: number
  detachmentId: string
  storeName: string
  storeCode: string | null
  matchedBy: 'code' | 'name'
  employeeId: string
  saName: string
}

export type ImportAttentionIssue = 'store_confirm' | 'sa_unknown' | 'sa_ambiguous'

export interface ImportAttentionRow {
  row: number
  rawStoreCode: string | null
  rawStoreName: string | null
  rawSaName: string
  /** The resolved store; null while a medium-confidence name match still needs confirming. */
  store: ImportStoreChoice | null
  storeCandidates: ImportStoreChoice[]
  /** SAs the name matched: none (unknown), one (resolved) or several (ambiguous). */
  saCandidates: ImportSa[]
  issues: ImportAttentionIssue[]
  /** "New SA - <name>" for an unknown / ambiguous SA, capped at the table's 80 characters. */
  suggestedLabel: string | null
}

export type ImportRejectKind = 'needs_review' | 'ineligible' | 'store_unmatched' | 'duplicate_store' | 'no_sa' | 'no_change'

export interface ImportRejectedRow {
  row: number
  kind: ImportRejectKind
  reason: string
  detachmentId: string | null
  rawStoreCode: string | null
  rawStoreName: string | null
  rawSaName: string | null
}

export interface ImportPreview {
  matched: ImportMatchedRow[]
  attention: ImportAttentionRow[]
  rejected: ImportRejectedRow[]
  totalRows: number
}

/** The user's choices on attention rows, keyed by sheet row number. */
export type ImportDecisions = Record<
  number,
  { detachmentId?: string; sa?: { employeeId: string } | { label: string } }
>

// ---------------------------------------------------------------------------
// File -> rows
// ---------------------------------------------------------------------------

const LABEL_MAX = 80
const HEADER_SCAN_ROWS = 10

const normHeader = (h: string): string =>
  h
    .toLowerCase()
    .replace(/#/g, ' no ')
    .replace(/[^a-z0-9]+/g, '')

// Alias order is irrelevant (exact match after normalising); "store" alone is a name column.
const CODE_HEADERS = new Set(['storecode', 'code', 'storeno', 'storenumber', 'storenum', 'storeid'])
const NAME_HEADERS = new Set(['storename', 'store', 'name', 'branch', 'branchname', 'outlet', 'outletname', 'location'])
const SA_HEADERS = new Set([
  'saname',
  'sa',
  'securityassistant',
  'proposedsa',
  'proposedsaname',
  'newsa',
  'newsaname',
  'assignedsa',
  'assignedto',
])

const cleanCell = (v: unknown): string =>
  String(v ?? '')
    .replace(/^﻿/, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

interface Columns {
  code: number
  name: number
  sa: number
}

function findColumns(headerRow: readonly string[]): Columns {
  const cols: Columns = { code: -1, name: -1, sa: -1 }
  headerRow.forEach((cell, i) => {
    const h = normHeader(cell)
    if (cols.code < 0 && CODE_HEADERS.has(h)) cols.code = i
    else if (cols.name < 0 && NAME_HEADERS.has(h)) cols.name = i
    else if (cols.sa < 0 && SA_HEADERS.has(h)) cols.sa = i
  })
  return cols
}

/** `storeCodes: false` (a client whose stores carry no code): a store name column is required, a code column alone is not enough. */
export interface ImportParseOptions {
  storeCodes?: boolean
}

const usable = (c: Columns, storeCodes: boolean): boolean => c.sa >= 0 && (c.name >= 0 || (storeCodes && c.code >= 0))

/**
 * Reads a grid of cells (header row somewhere in the first rows) into rows. `firstRow` is the sheet row
 * number of `grid[0]`, so row numbers match what the user sees in Excel.
 */
export function parseImportGrid(grid: readonly (readonly unknown[])[], firstRow = 1, opts: ImportParseOptions = {}): ImportGridResult {
  const storeCodes = opts.storeCodes ?? true
  const cells = grid.map((r) => r.map(cleanCell))
  const scan = Math.min(cells.length, HEADER_SCAN_ROWS)
  let headerAt = -1
  let cols: Columns = { code: -1, name: -1, sa: -1 }
  for (let i = 0; i < scan; i++) {
    const c = findColumns(cells[i])
    if (usable(c, storeCodes)) {
      headerAt = i
      cols = c
      break
    }
  }
  if (headerAt < 0) {
    const scanned = cells.slice(0, scan)
    const first = scanned.find((r) => r.some((c) => c !== ''))
    if (!first) return { rows: [], error: 'The file is empty.' }
    // Report from the scanned row with the most header-alias matches, earliest on a tie (a title row above the header must not hide it).
    const matches = (x: Columns): number => Number(x.code >= 0) + Number(x.name >= 0) + Number(x.sa >= 0)
    const best = scanned.map(findColumns).reduce<Columns | null>((b, x) => (matches(x) > (b ? matches(b) : 0) ? x : b), null)
    const c = best ?? findColumns(first)
    return {
      rows: [],
      error:
        c.sa < 0
          ? 'Could not find an SA name column (try a header such as "SA Name").'
          : storeCodes
            ? 'Could not find a store code or store name column (try "Store Code" or "Store Name").'
            : 'Could not find a store name column (try "Store Name").',
    }
  }

  const get = (row: readonly string[], i: number): string | null => (i >= 0 && row[i] ? row[i] : null)
  const rows: ImportFileRow[] = []
  for (let i = headerAt + 1; i < cells.length; i++) {
    const row = cells[i]
    const parsed = { storeCode: get(row, cols.code), storeName: get(row, cols.name), saName: get(row, cols.sa) }
    if (!parsed.storeCode && !parsed.storeName && !parsed.saName) continue
    rows.push({ row: firstRow + i, ...parsed })
  }
  return { rows, error: null }
}

export function parseImportCsv(text: string, opts: ImportParseOptions = {}): ImportGridResult {
  const parsed = Papa.parse<string[]>(text.replace(/^﻿/, '').replace(/\r\n?/g, '\n'), {
    header: false,
    skipEmptyLines: false,
    newline: '\n',
  })
  return parseImportGrid(parsed.data, 1, opts)
}

/** First worksheet of an .xlsx workbook. Never throws: an unreadable file comes back as `error`. */
export function parseImportXlsx(buf: Buffer | ArrayBuffer | Uint8Array, opts: ImportParseOptions = {}): ImportGridResult {
  try {
    const wb = XLSX.read(buf, { type: 'buffer' })
    const name = wb.SheetNames[0]
    const ws = name ? wb.Sheets[name] : undefined
    if (!ws) return { rows: [], error: 'The workbook has no sheets.' }
    const grid = XLSX.utils.sheet_to_json<string[]>(ws, { header: 1, blankrows: true, defval: '', raw: false })
    const ref = ws['!ref']
    const firstRow = ref ? XLSX.utils.decode_range(ref).s.r + 1 : 1
    return parseImportGrid(grid, firstRow, opts)
  } catch {
    return { rows: [], error: 'Could not read this file as a spreadsheet.' }
  }
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

/** Order-, case-, accent-, punctuation- and middle-initial-insensitive key for a person's full name. */
export function normalizeSaName(name: string): string {
  const tokens = name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
  const words = tokens.filter((t) => t.length > 1)
  return (words.length > 0 ? words : tokens).sort().join(' ')
}

const blockedReason = (s: ImportStoreRef): string | null =>
  s.needsReviewReason !== null
    ? `Needs review: ${s.needsReviewReason}`
    : s.ineligibleReason !== null
      ? `Not eligible: ${s.ineligibleReason}`
      : null

const choiceOf = (s: ImportStoreRef): ImportStoreChoice => ({
  detachmentId: s.detachmentId,
  name: s.name,
  storeCode: s.storeCode,
  blockedReason: blockedReason(s),
  currentEmployeeId: s.currentEmployeeId,
})

const digitsNoZeros = (code: string): string | null => (/^\d+$/.test(code) ? code.replace(/^0+(?=\d)/, '') : null)

type StoreMatch =
  | { kind: 'found'; store: ImportStoreRef; by: 'code' | 'name' }
  | { kind: 'confirm'; candidates: ImportStoreRef[] }
  | { kind: 'none' }

const HIGH_TIE_POINTS = 5

function makeStoreMatcher(stores: readonly ImportStoreRef[]): (code: string | null, name: string | null) => StoreMatch {
  const byCode = new Map<string, ImportStoreRef[]>()
  const byDigits = new Map<string, ImportStoreRef[]>()
  const push = (m: Map<string, ImportStoreRef[]>, k: string, s: ImportStoreRef) => {
    const list = m.get(k)
    if (list) list.push(s)
    else m.set(k, [s])
  }
  const lites: StoreLite[] = []
  const byId = new Map<string, ImportStoreRef>()
  for (const s of stores) {
    byId.set(s.detachmentId, s)
    lites.push({ id: s.detachmentId, store_code: s.storeCode ?? '', store_name: s.name, region: null, pc: null, agency: null })
    if (!s.storeCode) continue
    push(byCode, s.storeCode.trim().toLowerCase(), s)
    const d = digitsNoZeros(s.storeCode.trim())
    if (d !== null) push(byDigits, d, s)
  }

  return (code, name) => {
    if (code) {
      const exact = byCode.get(code.trim().toLowerCase())
      if (exact?.length === 1) return { kind: 'found', store: exact[0], by: 'code' }
      if (exact && exact.length > 1) return { kind: 'confirm', candidates: exact }
      const d = digitsNoZeros(code.trim())
      const loose = d === null ? undefined : byDigits.get(d)
      if (loose?.length === 1) return { kind: 'found', store: loose[0], by: 'code' }
    }
    if (name) {
      const ranked = rankCandidates(name, lites, { limit: 3 })
      if (ranked.length > 0) {
        const [top, second] = ranked
        const clear = !second || second.band !== 'high' || top.score - second.score > HIGH_TIE_POINTS
        if (top.band === 'high' && clear) return { kind: 'found', store: byId.get(top.store.id)!, by: 'name' }
        return { kind: 'confirm', candidates: ranked.map((c) => byId.get(c.store.id)!) }
      }
    }
    return { kind: 'none' }
  }
}

function makeSaMatcher(sas: readonly ImportSa[]): (name: string) => ImportSa[] {
  const byKey = new Map<string, ImportSa[]>()
  const seen = new Set<string>()
  for (const sa of sas) {
    if (seen.has(sa.employeeId)) continue
    seen.add(sa.employeeId)
    const key = normalizeSaName(sa.name)
    if (!key) continue
    const list = byKey.get(key)
    if (list) list.push(sa)
    else byKey.set(key, [sa])
  }
  return (name) => {
    const key = normalizeSaName(name)
    return key ? (byKey.get(key) ?? []) : []
  }
}

const suggestLabel = (name: string): string => `New SA - ${name}`.slice(0, LABEL_MAX)

/**
 * Adapts the page's classified stores into import targets (all eligible; needs-review ones flagged).
 * `proposalStoreIds` are the stores the selected proposal already has a row for: a sheet row naming the current SA of one
 * of those is let through (the import upserts the saved move to that SA) instead of being dropped as "no change".
 */
export function importStoresFromClassified(
  stores: readonly ClassifiedStore[],
  proposalStoreIds: ReadonlySet<string> = new Set(),
): ImportStoreRef[] {
  return stores.map(({ store, assignee }) => ({
    detachmentId: store.detachmentId,
    storeCode: store.storeCode,
    name: store.name,
    needsReviewReason:
      store.needsReview || assignee.kind === 'needs_review' ? (store.needsReviewReason ?? 'Needs review') : null,
    ineligibleReason: null,
    currentEmployeeId:
      assignee.kind === 'sa' && !store.needsReview && !proposalStoreIds.has(store.detachmentId) ? assignee.employeeId : null,
  }))
}

export function buildImportPreview(rows: readonly ImportFileRow[], ctx: ImportContext): ImportPreview {
  const matchStore = makeStoreMatcher(ctx.stores)
  const matchSa = makeSaMatcher(ctx.sas)
  const preview: ImportPreview = { matched: [], attention: [], rejected: [], totalRows: rows.length }
  const claimedBy = new Map<string, number>() // detachment id -> first row that resolved to it

  for (const r of rows) {
    const base = { row: r.row, rawStoreCode: r.storeCode, rawStoreName: r.storeName }
    const reject = (kind: ImportRejectKind, reason: string, detachmentId: string | null = null) =>
      preview.rejected.push({ ...base, kind, reason, detachmentId, rawSaName: r.saName })

    if (!r.saName) {
      reject('no_sa', 'No SA name on this row.')
      continue
    }
    if (!r.storeCode && !r.storeName) {
      reject('store_unmatched', 'No store code or store name on this row.')
      continue
    }

    const store = matchStore(r.storeCode, r.storeName)
    if (store.kind === 'none') {
      reject('store_unmatched', 'No store in this client matches the code or name.')
      continue
    }

    const issues: ImportAttentionIssue[] = []
    let resolved: ImportStoreRef | null = null
    let candidates: ImportStoreRef[] = []
    if (store.kind === 'found') {
      const why = blockedReason(store.store)
      if (why) {
        reject(store.store.needsReviewReason !== null ? 'needs_review' : 'ineligible', why, store.store.detachmentId)
        continue
      }
      const first = claimedBy.get(store.store.detachmentId)
      if (first !== undefined) {
        reject('duplicate_store', `This store is already on row ${first}.`, store.store.detachmentId)
        continue
      }
      claimedBy.set(store.store.detachmentId, r.row)
      resolved = store.store
    } else {
      candidates = store.candidates
      issues.push('store_confirm')
    }

    const sas = matchSa(r.saName)
    if (sas.length === 0) issues.push('sa_unknown')
    else if (sas.length > 1) issues.push('sa_ambiguous')

    if (issues.length === 0 && resolved && store.kind === 'found') {
      if (resolved.currentEmployeeId !== null && resolved.currentEmployeeId === sas[0].employeeId) {
        reject('no_change', 'Already covered by this SA.', resolved.detachmentId)
        continue
      }
      preview.matched.push({
        row: r.row,
        detachmentId: resolved.detachmentId,
        storeName: resolved.name,
        storeCode: resolved.storeCode,
        matchedBy: store.by,
        employeeId: sas[0].employeeId,
        saName: sas[0].name,
      })
      continue
    }

    preview.attention.push({
      ...base,
      rawSaName: r.saName,
      store: resolved ? choiceOf(resolved) : null,
      storeCandidates: candidates.map(choiceOf),
      saCandidates: sas.map((s) => ({ employeeId: s.employeeId, name: s.name })),
      issues,
      suggestedLabel: sas.length === 1 ? null : suggestLabel(r.saName),
    })
  }
  return preview
}

// ---------------------------------------------------------------------------
// Preview (+ decisions) -> SQL payload
// ---------------------------------------------------------------------------

/** What an attention row resolves to under the admin's choices; null while the store or the SA is still open. */
export interface ResolvedAttention {
  store: ImportStoreChoice
  employeeId: string | null
  label: string | null
  /** The chosen SA already covers the store (and the proposal holds no move for it): nothing to propose. */
  alreadyCovered: boolean
}

export function resolveAttention(a: ImportAttentionRow, d: ImportDecisions[number] | undefined): ResolvedAttention | null {
  const store = a.store ?? a.storeCandidates.find((c) => c.detachmentId === d?.detachmentId) ?? null
  if (!store || store.blockedReason !== null) return null
  let employeeId: string | null = null
  let label: string | null = null
  const sa = d?.sa
  if (sa && 'employeeId' in sa) employeeId = sa.employeeId || null
  else if (sa && 'label' in sa) label = sa.label.trim().slice(0, LABEL_MAX) || null
  else if (a.saCandidates.length === 1) employeeId = a.saCandidates[0].employeeId
  if (!employeeId && !label) return null
  return { store, employeeId, label, alreadyCovered: employeeId !== null && employeeId === store.currentEmployeeId }
}

/**
 * The `p_rows` payload: every auto-matched row, plus each attention row the user has settled (store
 * confirmed when it was a candidate, SA chosen or a TBD label typed; a lone matched SA needs no choice).
 * One entry per store, in file order. Blocked or unsettled rows are left out.
 */
export function buildImportPayload(preview: ImportPreview, decisions: ImportDecisions = {}): SaTerritoryImportRows {
  const entries: { row: number; payload: SaTerritoryImportRow }[] = preview.matched.map((m) => ({
    row: m.row,
    payload: { detachment_id: m.detachmentId, employee_id: m.employeeId, label: null },
  }))

  for (const a of preview.attention) {
    const r = resolveAttention(a, decisions[a.row])
    if (!r || r.alreadyCovered) continue // already covered by this SA: nothing to propose
    const { store, employeeId, label } = r

    entries.push({
      row: a.row,
      payload: { detachment_id: store.detachmentId, employee_id: employeeId, label: employeeId ? null : label },
    })
  }

  entries.sort((x, y) => x.row - y.row)
  const seen = new Set<string>()
  const out: SaTerritoryImportRows = []
  for (const { payload } of entries) {
    if (seen.has(payload.detachment_id)) continue
    seen.add(payload.detachment_id)
    out.push(payload)
  }
  return out
}
