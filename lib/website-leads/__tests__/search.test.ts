import { describe, it, expect } from 'vitest'
import {
  tokenizeLeadSearch,
  leadSearchOrExpr,
  applyLeadSearch,
  INQUIRY_SEARCH_COLUMNS,
  APPLICATION_SEARCH_COLUMNS,
} from '../search'

/** Minimal stand-in for a PostgREST builder: records every `.or()` argument. */
function fakeQuery() {
  const calls: string[] = []
  const q = { calls, or: (expr: string) => { calls.push(expr); return q } }
  return q
}

describe('tokenizeLeadSearch', () => {
  it('returns no tokens for empty/nullish input', () => {
    expect(tokenizeLeadSearch('')).toEqual([])
    expect(tokenizeLeadSearch(null)).toEqual([])
    expect(tokenizeLeadSearch(undefined)).toEqual([])
    expect(tokenizeLeadSearch('   ')).toEqual([])
  })

  it('splits on whitespace', () => {
    expect(tokenizeLeadSearch('acme makati')).toEqual(['acme', 'makati'])
  })

  it('strips PostgREST .or() syntax characters instead of escaping them', () => {
    // "Acme, Inc. (Makati)" would otherwise inject separators into the filter
    // string and silently break or widen the query.
    expect(tokenizeLeadSearch('Acme, Inc. (Makati)')).toEqual(['Acme', 'Inc.', 'Makati'])
  })

  it('strips backslashes — a literal one would escape the next filter character', () => {
    expect(tokenizeLeadSearch('acme\\corp')).toEqual(['acme', 'corp'])
  })

  it('escapes ILIKE wildcards so they match literally', () => {
    expect(tokenizeLeadSearch('50%')).toEqual(['50\\%'])
    expect(tokenizeLeadSearch('a_b')).toEqual(['a\\_b'])
  })

  it('does NOT strip guard rank prefixes — they are real words in company names', () => {
    // The divergence from tokenizeEmployeeSearch that this module exists for.
    expect(tokenizeLeadSearch('SO Foods')).toEqual(['SO', 'Foods'])
    expect(tokenizeLeadSearch('SR Trading')).toEqual(['SR', 'Trading'])
  })

  it('caps token count to bound the query-string length', () => {
    expect(tokenizeLeadSearch('a b c d e f g h i')).toHaveLength(6)
  })
})

describe('leadSearchOrExpr', () => {
  it('ORs the token across every column', () => {
    expect(leadSearchOrExpr('acme', INQUIRY_SEARCH_COLUMNS)).toBe(
      'company.ilike.%acme%,contact_person.ilike.%acme%,email.ilike.%acme%,phone.ilike.%acme%,site_details.ilike.%acme%',
    )
  })

  it('uses the applicant identity fields for the applications tab', () => {
    expect(leadSearchOrExpr('cruz', APPLICATION_SEARCH_COLUMNS)).toBe(
      'full_name.ilike.%cruz%,mobile.ilike.%cruz%,position.ilike.%cruz%,license_no.ilike.%cruz%,experience.ilike.%cruz%',
    )
  })

  it('covers the free-text column so location/role searches hit', () => {
    // "makati" only ever appears in site_details; "BPO" only in experience.
    expect(leadSearchOrExpr('makati', INQUIRY_SEARCH_COLUMNS)).toContain('site_details.ilike.%makati%')
    expect(leadSearchOrExpr('bpo', APPLICATION_SEARCH_COLUMNS)).toContain('experience.ilike.%bpo%')
  })

  it('searches only text columns — an ilike on a numeric column would error', () => {
    // num_guards is an integer; PostgREST rejects ilike against it.
    expect(INQUIRY_SEARCH_COLUMNS).not.toContain('num_guards')
  })
})

describe('applyLeadSearch', () => {
  it('leaves the builder untouched when there are no tokens', () => {
    const q = fakeQuery()
    expect(applyLeadSearch(q, [], INQUIRY_SEARCH_COLUMNS)).toBe(q)
    expect(q.calls).toEqual([])
  })

  it('chains one .or() per token so tokens AND together', () => {
    const q = fakeQuery()
    applyLeadSearch(q, tokenizeLeadSearch('acme makati'), INQUIRY_SEARCH_COLUMNS)
    // Derived from leadSearchOrExpr (asserted literally in its own describe
    // above) so adding a searchable column doesn't break this test too.
    expect(q.calls).toEqual([
      leadSearchOrExpr('acme', INQUIRY_SEARCH_COLUMNS),
      leadSearchOrExpr('makati', INQUIRY_SEARCH_COLUMNS),
    ])
    expect(q.calls).toHaveLength(2)
  })

  it('returns the chained builder', () => {
    const q = fakeQuery()
    expect(applyLeadSearch(q, ['acme'], INQUIRY_SEARCH_COLUMNS)).toBe(q)
  })
})
