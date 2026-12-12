import { describe, expect, it } from 'vitest'
import {
  LIST_NEEDS_SELECTION_ERROR, MAX_PACK_DETACHMENTS, MAX_PACK_LABEL_LENGTH, cleanPackLabel, detachmentChaseHref, hardCopiesHref, packHref, parseDetParam, parseLayoutParam,
} from '../chase-downloads'
import { DOC201_FULL_SELECTION, parseDocSelection } from '../doc-selection'
import {
  DOC201_FILTER_VIEWS, filterViewForSelection, filterViewSelection, selectionFromStoredView, storedViewForSelection,
} from '../doc-filter-views'

const BASE = '/dashboard/admin/deployment/expiring-files'
const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'

describe('detachmentChaseHref', () => {
  it('has no params for the full selection on Letter', () => {
    expect(detachmentChaseHref(A, 'pdf')).toBe(`${BASE}/detachment/${A}/pdf`)
    expect(detachmentChaseHref(A, 'xlsx', { selection: DOC201_FULL_SELECTION, paper: 'LEGAL' })).toBe(`${BASE}/detachment/${A}/xlsx`)
  })
  it('carries ?types= on both formats and ?paper=legal on the PDF only', () => {
    const selection = parseDocSelection('medical_cert,chest_xray')
    expect(detachmentChaseHref(A, 'pdf', { selection, paper: 'LEGAL' })).toBe(`${BASE}/detachment/${A}/pdf?types=medical_cert,chest_xray&paper=legal`)
    expect(detachmentChaseHref(A, 'xlsx', { selection, paper: 'LEGAL' })).toBe(`${BASE}/detachment/${A}/xlsx?types=medical_cert,chest_xray`)
  })
})

describe('packHref', () => {
  it('is the bare route for everything', () => {
    expect(packHref('pdf')).toBe(`${BASE}/print-pack/pdf`)
    expect(packHref('xlsx', { minGuards: 1 })).toBe(`${BASE}/print-pack/xlsx`)
  })
  it('combines types, paper (PDF), minGuards and det', () => {
    const selection = parseDocSelection('lesc,nbi_clearance')
    expect(packHref('pdf', { selection, paper: 'LEGAL', minGuards: 5, detachmentIds: [A, B] }))
      .toBe(`${BASE}/print-pack/pdf?types=nbi_clearance,lesc&paper=legal&minGuards=5&det=${A},${B}`)
    expect(packHref('xlsx', { selection, paper: 'LEGAL', detachmentIds: [A] }))
      .toBe(`${BASE}/print-pack/xlsx?types=nbi_clearance,lesc&det=${A}`)
  })
})

describe('compiled list: ?layout=list (no ?label=)', () => {
  const HC = '/dashboard/admin/deployment/expiring-files/hard-copies'
  it('packHref emits layout=list after det, on the PDF only, and never a label param', () => {
    const selection = parseDocSelection('lesc,nbi_clearance')
    expect(packHref('pdf', { selection, paper: 'LEGAL', detachmentIds: [A, B], layout: 'list' }))
      .toBe(`${BASE}/print-pack/pdf?types=nbi_clearance,lesc&paper=legal&det=${A},${B}&layout=list`)
    expect(packHref('pdf', { detachmentIds: [A], layout: 'list' })).toBe(`${BASE}/print-pack/pdf?det=${A}&layout=list`)
    expect(packHref('xlsx', { detachmentIds: [A], layout: 'list' })).toBe(`${BASE}/print-pack/xlsx?det=${A}`)
    expect(packHref('pdf', { detachmentIds: [A, B], layout: 'list' })).not.toContain('label')
  })
  it('packHref omits layout for the default layout', () => {
    expect(packHref('pdf', { detachmentIds: [A], layout: 'pages' })).toBe(`${BASE}/print-pack/pdf?det=${A}`)
    expect(packHref('pdf')).toBe(`${BASE}/print-pack/pdf`)
  })
  it('a list without a detachment selection emits no layout=list (the routes refuse it), for both builders', () => {
    expect(packHref('pdf', { layout: 'list' })).toBe(`${BASE}/print-pack/pdf`)
    expect(packHref('pdf', { layout: 'list', detachmentIds: null })).toBe(`${BASE}/print-pack/pdf`)
    expect(hardCopiesHref('pdf', { layout: 'list' })).toBe(`${HC}/pdf`)
  })
  it('hardCopiesHref follows the same rules', () => {
    expect(hardCopiesHref('pdf', { detachmentIds: [A, B], layout: 'list' })).toBe(`${HC}/pdf?det=${A},${B}&layout=list`)
    expect(hardCopiesHref('xlsx', { detachmentIds: [A, B], layout: 'list' })).toBe(`${HC}/xlsx?det=${A},${B}`)
    expect(hardCopiesHref('pdf', { detachmentIds: [A, B] })).toBe(`${HC}/pdf?det=${A},${B}`)
  })
  it('LIST_NEEDS_SELECTION_ERROR is a fixed sentence', () => {
    expect(LIST_NEEDS_SELECTION_ERROR).toBe('The one-list PDF needs a detachment selection.')
  })
  it('parseLayoutParam is strict about `list` and degrades everything else to the page-run layout', () => {
    expect(parseLayoutParam('list')).toBe('list')
    expect(parseLayoutParam(' LIST ')).toBe('list')
    for (const raw of [null, undefined, '', 'pages', 'lists', 'table', "list'--"]) expect(parseLayoutParam(raw)).toBe('pages')
  })
  it('cleanPackLabel trims, collapses whitespace, drops control characters, caps by code point and returns null when empty', () => {
    expect(cleanPackLabel('  McDonalds ·\t Marlon,\n Leonor ')).toBe('McDonalds · Marlon, Leonor')
    expect(cleanPackLabel('a\u0000b\u0007c')).toBe('a b c')
    expect(cleanPackLabel('x'.repeat(200))).toHaveLength(MAX_PACK_LABEL_LENGTH)
    expect(Array.from(cleanPackLabel('😀'.repeat(200))!)).toHaveLength(MAX_PACK_LABEL_LENGTH)
    for (const raw of [null, undefined, '', '   ', '\u0000\n']) expect(cleanPackLabel(raw)).toBeNull()
  })
})

describe('parseDetParam', () => {
  it('absent = every detachment', () => {
    expect(parseDetParam(null)).toEqual({ ok: true, ids: null })
    expect(parseDetParam(undefined)).toEqual({ ok: true, ids: null })
  })
  it('keeps UUIDs, de-duplicated (case-insensitively), in first-seen order, tolerating a trailing comma', () => {
    expect(parseDetParam(`${B},${A},${B.toUpperCase()},`)).toEqual({ ok: true, ids: [B, A] })
  })
  it('rejects an invalid id, an empty list and a non-list', () => {
    expect(parseDetParam(`${A},not-a-uuid`)).toEqual({ ok: false })
    expect(parseDetParam('')).toEqual({ ok: false })
    expect(parseDetParam(',')).toEqual({ ok: false })
    expect(parseDetParam(`${A}' or 1=1`)).toEqual({ ok: false })
  })
  it('caps the number of DISTINCT ids', () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    expect(parseDetParam(ids(MAX_PACK_DETACHMENTS).join(',')).ok).toBe(true)
    expect(parseDetParam(ids(MAX_PACK_DETACHMENTS + 1).join(','))).toEqual({ ok: false })
    // duplicates do not count towards the distinct cap...
    expect(parseDetParam(Array(MAX_PACK_DETACHMENTS).fill(A).join(',')).ok).toBe(true)
    // ...but an absurdly long raw value is refused before it is split
    expect(parseDetParam(Array(MAX_PACK_DETACHMENTS * 2).fill(A).join(','))).toEqual({ ok: false })
  })
})

describe('parseDetParam: the Accessibility "none" token', () => {
  it("rejects 'none' without allowNone (Expiring files has no no-detachment row and must not silently accept it)", () => {
    expect(parseDetParam('none')).toEqual({ ok: false })
    expect(parseDetParam(`none,${A}`)).toEqual({ ok: false })
  })
  it("accepts 'none,<uuid>' with allowNone: includeNone true, ids [uuid]; 'none' alone is ids [] ; duplicates collapse", () => {
    expect(parseDetParam(`none,${A}`, { allowNone: true })).toEqual({ ok: true, ids: [A], includeNone: true })
    expect(parseDetParam('none', { allowNone: true })).toEqual({ ok: true, ids: [], includeNone: true })
    expect(parseDetParam(`NONE,${A},none,${A}`, { allowNone: true })).toEqual({ ok: true, ids: [A], includeNone: true })
  })
  it('refuses 301 tokens even with allowNone (none counts toward the cap)', () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    expect(parseDetParam(`none,${ids(MAX_PACK_DETACHMENTS - 1).join(',')}`, { allowNone: true }).ok).toBe(true)
    expect(parseDetParam(`none,${ids(MAX_PACK_DETACHMENTS).join(',')}`, { allowNone: true })).toEqual({ ok: false })
    expect(parseDetParam(ids(MAX_PACK_DETACHMENTS + 1).join(','), { allowNone: true })).toEqual({ ok: false })
  })
})

describe('chips are presets of the document selection', () => {
  it('every chip round-trips: preset -> selection -> the same chip', () => {
    for (const v of DOC201_FILTER_VIEWS) {
      expect(filterViewForSelection(filterViewSelection(v.id))).toBe(v.id)
    }
  })
  it('a hand-picked set lights no chip; a chip plus `other` lights none; all eight grid docs without `other` lights none', () => {
    expect(filterViewForSelection(parseDocSelection('lesc,drug_test'))).toBeNull()
    expect(filterViewForSelection(parseDocSelection('lesc,other'))).toBeNull()
    expect(filterViewForSelection(parseDocSelection('lesc,nbi_clearance,police_clearance,barangay_clearance,medical_cert,chest_xray,neuro_psych,drug_test'))).toBeNull()
  })
  it('maps the old stored view ids onto selections, and reads a stored ?types= string', () => {
    expect(selectionFromStoredView('neuro').keys).toEqual(['neuro_psych'])
    expect(selectionFromStoredView('clearances').keys).toEqual(['nbi_clearance', 'barangay_clearance', 'police_clearance'])
    expect(selectionFromStoredView('clinic').other).toBe(false)
    expect(selectionFromStoredView('all')).toEqual(DOC201_FULL_SELECTION)
    expect(selectionFromStoredView('med')).toEqual(DOC201_FULL_SELECTION)       // the retired id
    expect(selectionFromStoredView(null)).toEqual(DOC201_FULL_SELECTION)
    expect(selectionFromStoredView('lesc,drug_test').keys).toEqual(['drug_test', 'lesc'])
  })
  it('remembers a chip as its view id (older builds still read it) and a custom set as ?types=', () => {
    expect(storedViewForSelection(filterViewSelection('drug'))).toBe('drug')
    expect(storedViewForSelection(DOC201_FULL_SELECTION)).toBe('all')
    expect(storedViewForSelection(parseDocSelection('lesc,drug_test'))).toBe('drug_test,lesc')
  })
})

describe('hardCopiesHref', () => {
  const EF = '/dashboard/admin/deployment/expiring-files/hard-copies'
  const A = '11111111-1111-4111-8111-111111111111'
  const B = '22222222-2222-4222-8222-222222222222'
  it('all sites = no ?det=; one or many sites = ?det= (round-trips through parseDetParam); PDF only gets ?paper=', () => {
    expect(hardCopiesHref('pdf')).toBe(`${EF}/pdf`)
    expect(hardCopiesHref('xlsx', { detachmentIds: null })).toBe(`${EF}/xlsx`)
    expect(hardCopiesHref('pdf', { detachmentIds: [A] })).toBe(`${EF}/pdf?det=${A}`)
    expect(hardCopiesHref('xlsx', { detachmentIds: [A, B], paper: 'LEGAL' })).toBe(`${EF}/xlsx?det=${A},${B}`)
    expect(hardCopiesHref('pdf', { paper: 'LEGAL' })).toBe(`${EF}/pdf?paper=legal`)
    expect(parseDetParam(new URL(`http://x${hardCopiesHref('pdf', { detachmentIds: [A, B] })}`).searchParams.get('det'))).toEqual({ ok: true, ids: [A, B] })
  })
  it('carries the document selection like the pack', () => {
    expect(hardCopiesHref('pdf', { selection: parseDocSelection('nbi_clearance') })).toBe(`${EF}/pdf?types=nbi_clearance`)
  })
})
