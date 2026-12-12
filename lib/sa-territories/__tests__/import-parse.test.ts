import * as XLSX from 'xlsx'
import { describe, expect, it } from 'vitest'
import {
  buildImportPayload,
  buildImportPreview,
  importStoresFromClassified,
  normalizeSaName,
  parseImportCsv,
  parseImportGrid,
  parseImportXlsx,
  resolveAttention,
  type ImportContext,
  type ImportSa,
  type ImportStoreRef,
} from '../import-parse'
import type { ClassifiedStore } from '../types'

// Everything below is synthetic: invented stores, invented people.
const store = (id: string, code: string | null, name: string, over: Partial<ImportStoreRef> = {}): ImportStoreRef => ({
  detachmentId: id,
  storeCode: code,
  name,
  needsReviewReason: null,
  ineligibleReason: null,
  currentEmployeeId: null,
  ...over,
})
const STORES: ImportStoreRef[] = [
  store('d1', '1001', 'Alpha Plaza'),
  store('d2', '1002', 'Beta Mall'),
  store('d3', '1003', 'Gamma Central'),
  store('d4', '1004', 'Delta Junction', { needsReviewReason: 'Two SA assignments' }),
  store('d5', '1005', 'Epsilon Square', { ineligibleReason: 'Store is closed' }),
  store('d6', '1006', 'Zeta Gardens'),
]
const SAS: ImportSa[] = [
  { employeeId: 'e-ana', name: 'Rivera, Ana B.' },
  { employeeId: 'e-ben', name: 'Cruz, Ben' },
  { employeeId: 'e-cy1', name: 'Dela Paz, Cy' },
  { employeeId: 'e-cy2', name: 'Cy Dela Paz' },
]
const CTX: ImportContext = { stores: STORES, sas: SAS }

const SIX_ROW_CSV = [
  'Store Code,Store Name,SA Name',
  '1001,Alpha Plaza,"Rivera, Ana B."',
  '1002,,Ben Cruz',
  ',Gamma Central Mall,ana rivera',
  '1004,Delta Junction,Ben Cruz',
  '1005,Epsilon Square,Ben Cruz',
  '1006,Zeta Gardens,"Newcomer, Zed"',
].join('\r\n')

describe('parseImportCsv', () => {
  it('reads a CRLF file into rows with 1-based sheet row numbers', () => {
    const r = parseImportCsv(SIX_ROW_CSV + '\r\n')
    expect(r.error).toBeNull()
    expect(r.rows).toHaveLength(6)
    expect(r.rows[0]).toEqual({ row: 2, storeCode: '1001', storeName: 'Alpha Plaza', saName: 'Rivera, Ana B.' })
    expect(r.rows[1]).toEqual({ row: 3, storeCode: '1002', storeName: null, saName: 'Ben Cruz' })
    expect(r.rows[2].storeCode).toBeNull()
  })

  it('normalises CRLF and line breaks inside quoted cells, a BOM and stray whitespace', () => {
    const r = parseImportCsv('﻿store code , store name,sa name\r\n 1001 ,"Alpha\r\n Plaza","Ana\r\nRivera"\r\n')
    expect(r.error).toBeNull()
    expect(r.rows).toEqual([{ row: 2, storeCode: '1001', storeName: 'Alpha Plaza', saName: 'Ana Rivera' }])
  })

  it('accepts header variants', () => {
    const variants = [
      'Store No.,Branch,Proposed SA',
      'STORE_CODE,STORE-NAME,Security Assistant',
      'Code,Outlet,New SA',
      'store #,store,SA',
    ]
    for (const header of variants) {
      const r = parseImportCsv(`${header}\n1001,Alpha Plaza,Ana Rivera\n`)
      expect(r.error, header).toBeNull()
      expect(r.rows[0], header).toEqual({ row: 2, storeCode: '1001', storeName: 'Alpha Plaza', saName: 'Ana Rivera' })
    }
  })

  it('works with only a store name column, or only a store code column', () => {
    const names = parseImportCsv('Store Name,SA Name\nAlpha Plaza,Ana Rivera\n')
    expect(names.error).toBeNull()
    expect(names.rows[0]).toEqual({ row: 2, storeCode: null, storeName: 'Alpha Plaza', saName: 'Ana Rivera' })
    const codes = parseImportCsv('Store Code,SA Name\n1001,Ana Rivera\n')
    expect(codes.error).toBeNull()
    expect(codes.rows[0].storeCode).toBe('1001')
  })

  it('skips fully blank rows but keeps their row numbers honest', () => {
    const r = parseImportCsv('Store Code,SA Name\n1001,Ana\n,\n1002,Ben\n')
    expect(r.rows.map((x) => x.row)).toEqual([2, 4])
  })

  it('reports a missing SA or store column instead of guessing', () => {
    expect(parseImportCsv('Store Code,Store Name\n1001,Alpha\n').error).toMatch(/SA name/i)
    expect(parseImportCsv('Foo,SA Name\nx,y\n').error).toMatch(/store code or store name/i)
    expect(parseImportCsv('').error).not.toBeNull()
  })

  it('a data cell "SA" under a Role column does not outrank the real header row: the missing SA column is reported', () => {
    expect(parseImportCsv('Store Name,Role\nSA,Ana\n').error).toMatch(/SA name column/)
  })

  it('Planet Sports: a one-cell title row that is a store-name alias does not outrank the real header row', () => {
    const csv = 'Location\nStore Code,SA Name\n1001,Ana Rivera\n'
    expect(parseImportCsv(csv, { storeCodes: false }).error).toBe('Could not find a store name column (try "Store Name").')
  })

  it('Planet Sports (no store codes): a title row above `Store Code,SA Name` reports the missing store name column, not the SA column', () => {
    const csv = 'December moves\nStore Code,SA Name\n1001,Ana Rivera\n'
    expect(parseImportCsv(csv, { storeCodes: false }).error).toBe('Could not find a store name column (try "Store Name").')
    expect(parseImportCsv(csv).rows).toHaveLength(1) // McDonald's: a code column is enough
  })
})

describe('parseImportGrid / parseImportXlsx', () => {
  it('finds the header row below a title row', () => {
    const r = parseImportGrid([['Proposal moves'], [''], ['Store Code', 'SA Name'], ['1001', 'Ana Rivera']])
    expect(r.error).toBeNull()
    expect(r.rows).toEqual([{ row: 4, storeCode: '1001', storeName: null, saName: 'Ana Rivera' }])
  })

  it('reads the first sheet of an xlsx workbook', () => {
    const ws = XLSX.utils.aoa_to_sheet([
      ['Store Code', 'Store Name', 'SA Name'],
      ['1001', 'Alpha Plaza', 'Rivera, Ana B.'],
      [1002, 'Beta Mall', 'Ben Cruz'],
    ])
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, 'Moves')
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer
    const r = parseImportXlsx(buf)
    expect(r.error).toBeNull()
    expect(r.rows).toEqual([
      { row: 2, storeCode: '1001', storeName: 'Alpha Plaza', saName: 'Rivera, Ana B.' },
      { row: 3, storeCode: '1002', storeName: 'Beta Mall', saName: 'Ben Cruz' },
    ])
  })

  it('reports an unreadable workbook as an error, not a throw', () => {
    expect(parseImportXlsx(Buffer.from('not a workbook at all')).error).not.toBeNull()
  })
})

describe('normalizeSaName', () => {
  it('ignores case, accents, punctuation, order and middle initials', () => {
    const k = normalizeSaName('Dela Paz, Cy A.')
    expect(normalizeSaName('cy dela paz')).toBe(k)
    expect(normalizeSaName('  CY   DELA-PAZ ')).toBe(k)
    expect(normalizeSaName('Ana Réyes')).toBe(normalizeSaName('Reyes, Ana'))
    expect(normalizeSaName('')).toBe('')
  })
})

describe('buildImportPreview (six-row synthetic file)', () => {
  const preview = buildImportPreview(parseImportCsv(SIX_ROW_CSV).rows, CTX)

  it('auto-matches code and high-confidence name rows', () => {
    expect(preview.matched.map((m) => [m.row, m.detachmentId, m.employeeId, m.matchedBy])).toEqual([
      [2, 'd1', 'e-ana', 'code'],
      [3, 'd2', 'e-ben', 'code'],
      [4, 'd3', 'e-ana', 'name'],
    ])
  })

  it('rejects needs-review and ineligible stores with a reason', () => {
    expect(preview.rejected.map((r) => [r.row, r.kind, r.detachmentId])).toEqual([
      [5, 'needs_review', 'd4'],
      [6, 'ineligible', 'd5'],
    ])
    expect(preview.rejected[0].reason).toContain('Two SA assignments')
    expect(preview.rejected[1].reason).toContain('Store is closed')
  })

  it('sends an unknown SA to needs-attention with a suggested TBD label', () => {
    expect(preview.attention).toHaveLength(1)
    const a = preview.attention[0]
    expect(a.row).toBe(7)
    expect(a.store).toMatchObject({ detachmentId: 'd6', name: 'Zeta Gardens' })
    expect(a.issues).toEqual(['sa_unknown'])
    expect(a.saCandidates).toEqual([])
    expect(a.suggestedLabel).toBe('New SA - Newcomer, Zed')
  })

  it('accounts for every row', () => {
    expect(preview.totalRows).toBe(6)
    expect(preview.matched.length + preview.attention.length + preview.rejected.length).toBe(6)
  })
})

describe('buildImportPreview edge cases', () => {
  const run = (csv: string, ctx: ImportContext = CTX) => buildImportPreview(parseImportCsv(csv).rows, ctx)

  it('flags an ambiguous SA name with its candidates', () => {
    const p = run('Store Code,SA Name\n1001,Cy Dela Paz\n')
    expect(p.matched).toEqual([])
    expect(p.attention[0].issues).toEqual(['sa_ambiguous'])
    expect(p.attention[0].saCandidates.map((c) => c.employeeId).sort()).toEqual(['e-cy1', 'e-cy2'])
    expect(p.attention[0].store?.detachmentId).toBe('d1')
  })

  it('asks for confirmation on a medium-confidence store name', () => {
    const p = run('Store Name,SA Name\nBeta Mall Annex Extra Wing,Ben Cruz\n')
    expect(p.matched).toEqual([])
    const a = p.attention[0]
    expect(a.issues).toEqual(['store_confirm'])
    expect(a.store).toBeNull()
    expect(a.storeCandidates.map((c) => c.detachmentId)).toEqual(['d2'])
    expect(a.saCandidates).toEqual([{ employeeId: 'e-ben', name: 'Cruz, Ben' }])
  })

  it('rejects a store that matches nothing', () => {
    const p = run('Store Code,Store Name,SA Name\n9999,Qux Hall,Ben Cruz\n')
    expect(p.rejected).toHaveLength(1)
    expect(p.rejected[0].kind).toBe('store_unmatched')
  })

  it('falls back to the name when the code is unknown', () => {
    const p = run('Store Code,Store Name,SA Name\n9999,Gamma Central Mall,Ben Cruz\n')
    expect(p.matched.map((m) => [m.detachmentId, m.matchedBy])).toEqual([['d3', 'name']])
  })

  it('matches a code Excel stripped leading zeros from, only when unique', () => {
    const ctx = { ...CTX, stores: [store('z1', '0055', 'Lima Hub'), store('z2', '0155', 'Mike Row')] }
    expect(run('Store Code,SA Name\n55,Ben Cruz\n', ctx).matched[0].detachmentId).toBe('z1')
    const dup = { ...CTX, stores: [store('z1', '0055', 'Lima Hub'), store('z3', '055', 'Lima Two')] }
    expect(run('Store Code,SA Name\n55,Ben Cruz\n', dup).matched).toEqual([])
  })

  it('treats the code exactly: a different code is not a fuzzy hit', () => {
    const p = run('Store Code,SA Name\n1011,Ben Cruz\n')
    expect(p.rejected[0].kind).toBe('store_unmatched')
  })

  it('rejects a row with no SA name and a repeated store', () => {
    const p = run('Store Code,SA Name\n1001,\n1002,Ben Cruz\n1002,Ana Rivera\n')
    expect(p.rejected.map((r) => [r.row, r.kind])).toEqual([
      [2, 'no_sa'],
      [4, 'duplicate_store'],
    ])
    expect(p.matched.map((m) => m.detachmentId)).toEqual(['d2'])
  })

  it('R1 follow-up: rejects a row naming the SA who already covers the store ("no change")', () => {
    const ctx = { ...CTX, stores: [store('d1', '1001', 'Alpha Plaza', { currentEmployeeId: 'e-ana' }), store('d2', '1002', 'Beta Mall', { currentEmployeeId: 'e-ana' })] }
    const p = run('Store Code,SA Name\n1001,Ana Rivera\n1002,Ben Cruz\n', ctx)
    expect(p.rejected.map((r) => [r.row, r.kind, r.detachmentId])).toEqual([[2, 'no_change', 'd1']])
    expect(p.rejected[0].reason).toBe('Already covered by this SA.')
    expect(p.matched.map((m) => m.detachmentId)).toEqual(['d2'])
  })

  it('R1 follow-up: a confirmed store already covered by the chosen SA is left out of the payload', () => {
    const ctx = { ...CTX, stores: [store('d2', '1002', 'Beta Mall', { currentEmployeeId: 'e-ben' })] }
    const p = run('Store Name,SA Name\nBeta Mall Annex Extra Wing,Ben Cruz\n', ctx)
    expect(buildImportPayload(p, { 2: { detachmentId: 'd2', sa: { employeeId: 'e-ben' } } })).toEqual([])
    expect(buildImportPayload(p, { 2: { detachmentId: 'd2', sa: { label: 'New SA - Q' } } })).toHaveLength(1)
  })

  it('caps a suggested label at the 80 characters the table allows', () => {
    const long = 'X'.repeat(200)
    const p = run(`Store Code,SA Name\n1001,${long}\n`)
    expect(p.attention[0].suggestedLabel!.length).toBeLessThanOrEqual(80)
  })
})

describe('importStoresFromClassified', () => {
  it('derives needs-review reasons from classified stores', () => {
    const c: ClassifiedStore[] = [
      {
        assignee: { kind: 'needs_review' },
        store: {
          detachmentId: 'd9', name: 'Iota', storeCode: '1009', status: 'operational', lat: null, lng: null,
          area: null, city: null, storeRegion: null, saEmployeeIds: [], needsReview: true, needsReviewReason: 'Two SAs',
        },
      },
      {
        assignee: { kind: 'unassigned' },
        store: {
          detachmentId: 'd8', name: 'Kappa', storeCode: null, status: 'operational', lat: null, lng: null,
          area: null, city: null, storeRegion: null, saEmployeeIds: [], needsReview: false, needsReviewReason: null,
        },
      },
    ]
    expect(importStoresFromClassified(c)).toEqual([
      { detachmentId: 'd9', storeCode: '1009', name: 'Iota', needsReviewReason: 'Two SAs', ineligibleReason: null, currentEmployeeId: null },
      { detachmentId: 'd8', storeCode: null, name: 'Kappa', needsReviewReason: null, ineligibleReason: null, currentEmployeeId: null },
    ])
  })

  it('R2-B1: a store the proposal already moves is not "already covered" by its current SA', () => {
    const mk = (id: string, code: string): ClassifiedStore => ({
      assignee: { kind: 'sa', employeeId: 'e-ana' },
      store: {
        detachmentId: id, name: `Store ${code}`, storeCode: code, status: 'operational', lat: null, lng: null,
        area: null, city: null, storeRegion: null, saEmployeeIds: ['e-ana'], needsReview: false, needsReviewReason: null,
      },
    })
    const classified = [mk('d1', '1001'), mk('d2', '1002')]
    // d1 has a saved move (say to Ben); d2 has none.
    const refs = importStoresFromClassified(classified, new Set(['d1']))
    expect(refs.map((r) => [r.detachmentId, r.currentEmployeeId])).toEqual([['d1', null], ['d2', 'e-ana']])

    const p = buildImportPreview(parseImportCsv('Store Code,SA Name\n1001,Ana Rivera\n1002,Ana Rivera\n').rows, { stores: refs, sas: SAS })
    // d1 goes through (the import replaces the saved move with Ana); d2 is a true no-op.
    expect(p.matched.map((m) => [m.detachmentId, m.employeeId])).toEqual([['d1', 'e-ana']])
    expect(p.rejected.map((r) => [r.detachmentId, r.kind])).toEqual([['d2', 'no_change']])
    expect(buildImportPayload(p)).toEqual([{ detachment_id: 'd1', employee_id: 'e-ana', label: null }])
  })

  it('R2-B1: a settled attention row on a store with a saved move is still written', () => {
    const refs = [store('d2', '1002', 'Beta Mall', { currentEmployeeId: null })]
    const p = buildImportPreview(parseImportCsv('Store Name,SA Name\nBeta Mall Annex Extra Wing,Ben Cruz\n').rows, { stores: refs, sas: SAS })
    expect(buildImportPayload(p, { 2: { detachmentId: 'd2', sa: { employeeId: 'e-ben' } } })).toEqual([
      { detachment_id: 'd2', employee_id: 'e-ben', label: null },
    ])
  })
})

describe('buildImportPayload', () => {
  const preview = buildImportPreview(parseImportCsv(SIX_ROW_CSV).rows, CTX)

  it('emits only the auto-matched rows by default, in the SQL payload shape', () => {
    expect(buildImportPayload(preview)).toEqual([
      { detachment_id: 'd1', employee_id: 'e-ana', label: null },
      { detachment_id: 'd2', employee_id: 'e-ben', label: null },
      { detachment_id: 'd3', employee_id: 'e-ana', label: null },
    ])
  })

  it('adds an attention row once the user decides: a TBD label or an employee', () => {
    const labelled = buildImportPayload(preview, { 7: { sa: { label: 'New SA - Newcomer, Zed' } } })
    expect(labelled.at(-1)).toEqual({ detachment_id: 'd6', employee_id: null, label: 'New SA - Newcomer, Zed' })
    const picked = buildImportPayload(preview, { 7: { sa: { employeeId: 'e-ben' } } })
    expect(picked.at(-1)).toEqual({ detachment_id: 'd6', employee_id: 'e-ben', label: null })
  })

  it('needs a confirmed store for a medium-confidence row, and ignores unusable decisions', () => {
    const p = buildImportPreview(
      parseImportCsv('Store Name,SA Name\nBeta Mall Annex Extra Wing,Ben Cruz\n').rows,
      CTX,
    )
    expect(buildImportPayload(p, { 2: { sa: { employeeId: 'e-ben' } } })).toEqual([])
    expect(buildImportPayload(p, { 2: { detachmentId: 'd2', sa: { employeeId: 'e-ben' } } })).toEqual([
      { detachment_id: 'd2', employee_id: 'e-ben', label: null },
    ])
    // a store id that is not one of the row's candidates is ignored
    expect(buildImportPayload(p, { 2: { detachmentId: 'd1', sa: { employeeId: 'e-ben' } } })).toEqual([])
    // blank labels are ignored
    expect(buildImportPayload(preview, { 7: { sa: { label: '   ' } } })).toHaveLength(3)
  })

  it('never emits one store twice', () => {
    const p = buildImportPreview(parseImportCsv('Store Code,SA Name\n1001,Ana Rivera\n1001,Ben Cruz\n').rows, CTX)
    const payload = buildImportPayload(p)
    expect(payload.map((r) => r.detachment_id)).toEqual(['d1'])
  })
})

describe('resolveAttention (R2-F1)', () => {
  const ctx = { ...CTX, stores: [store('d2', '1002', 'Beta Mall', { currentEmployeeId: 'e-ben' }), store('d3', '1003', 'Gamma Central', { currentEmployeeId: null })] }
  const p = buildImportPreview(parseImportCsv('Store Name,SA Name\nBeta Mall Annex Extra Wing,Ben Cruz\n').rows, ctx)

  it('flags a chosen SA that already covers the confirmed store, and nothing else', () => {
    expect(resolveAttention(p.attention[0], undefined)).toBeNull() // store not confirmed yet
    expect(resolveAttention(p.attention[0], { detachmentId: 'd2' })).toMatchObject({ employeeId: 'e-ben', alreadyCovered: true })
    expect(resolveAttention(p.attention[0], { detachmentId: 'd2', sa: { employeeId: 'e-ana' } })).toMatchObject({ alreadyCovered: false })
    expect(resolveAttention(p.attention[0], { detachmentId: 'd2', sa: { label: ' New SA - Q ' } })).toMatchObject({
      employeeId: null,
      label: 'New SA - Q',
      alreadyCovered: false,
    })
  })
})
