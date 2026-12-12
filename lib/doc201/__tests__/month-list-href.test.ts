import { describe, expect, it } from 'vitest'
import { monthListHref } from '../month-list-href'
import { DOC201_MEDICAL_KEYS } from '../expiry'

const BASE = '/dashboard/admin/deployment/expiring-files/history'

// The count line on the list page must equal the clicked cell, so the link must carry exactly the keys and scope the cell counted.
describe('monthListHref', () => {
  it('a row cell carries its one document type', () => {
    expect(monthListHref('2026-11', ['nbi_clearance'], null)).toBe(`${BASE}/2026-11?doc=nbi_clearance`)
  })

  it('the unnarrowed Total carries no doc filter (every type)', () => {
    expect(monthListHref('2026-11', null, null)).toBe(`${BASE}/2026-11`)
  })

  it('the clinic view carries its whole key set', () => {
    expect(monthListHref('2026-11', DOC201_MEDICAL_KEYS, null)).toBe(`${BASE}/2026-11?doc=${DOC201_MEDICAL_KEYS.join(',')}`)
  })

  it('a scoped table adds the detachment, with or without a doc filter', () => {
    expect(monthListHref('2026-12', ['lesc'], 'd-1')).toBe(`${BASE}/2026-12?doc=lesc&det=d-1`)
    expect(monthListHref('2026-12', null, 'd-1')).toBe(`${BASE}/2026-12?det=d-1`)
  })
})
