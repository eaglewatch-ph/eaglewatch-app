import { describe, it, expect } from 'vitest'
import {
  normalizeAccessibilityTab, normalizeFlagsView, parseOldSiteField, OLD_SITE_FIELD_PARAMS, normalizeOverdueView, SUBMISSIONS_PAGE_SIZE,
  OVERDUE_TAXONOMY, SUBMISSIONS_TAXONOMY, ACCESSIBILITY_TABS, parseOverduePerPage,
} from './config'

describe('normalizeAccessibilityTab', () => {
  it('defaults to overdue', () => {
    expect(normalizeAccessibilityTab(undefined)).toBe('overdue')
    expect(normalizeAccessibilityTab('junk')).toBe('overdue')
    expect(normalizeAccessibilityTab(['submissions', 'overdue'])).toBe('submissions')
  })
  it('accepts all four valid tabs', () => {
    expect(normalizeAccessibilityTab('overdue')).toBe('overdue')
    expect(normalizeAccessibilityTab('submissions')).toBe('submissions')
    expect(normalizeAccessibilityTab('travel')).toBe('travel')
    expect(normalizeAccessibilityTab('form')).toBe('form')
    expect(normalizeAccessibilityTab('flags')).toBe('flags')
  })
})

describe('normalizeFlagsView', () => {
  it('defaults to the open flags, so a foreign ?view= never blanks the Address flags tab', () => {
    expect(normalizeFlagsView(undefined)).toBe('cases')
    expect(normalizeFlagsView('addresses')).toBe('cases')
    expect(normalizeFlagsView('needs-hr')).toBe('needs-hr')
    expect(normalizeFlagsView('old-site')).toBe('old-site')
    expect(normalizeFlagsView(['old-site', 'needs-hr'])).toBe('old-site')
    expect(normalizeFlagsView('contacts')).toBe('cases')
  })
})

describe('parseOldSiteField', () => {
  it('maps the three URL values to the database values and everything else to "all fields", so a stray ?field= never reaches the database (it would answer bad_field)', () => {
    expect(parseOldSiteField('contact')).toBe('contact')
    expect(parseOldSiteField('civil-status')).toBe('civil_status')
    expect(parseOldSiteField('address')).toBe('address')
    expect(parseOldSiteField(['address', 'contact'])).toBe('address')
    expect(parseOldSiteField('civil_status')).toBeNull()
    expect(parseOldSiteField('phone')).toBeNull()
    expect(parseOldSiteField('')).toBeNull()
    expect(parseOldSiteField(undefined)).toBeNull()
    expect(parseOldSiteField('toString')).toBeNull()
  })
  it('round-trips every field it builds a link for', () => {
    for (const f of ['contact', 'civil_status', 'address'] as const) expect(parseOldSiteField(OLD_SITE_FIELD_PARAMS[f])).toBe(f)
  })
})

describe('normalizeOverdueView', () => {
  it("defaults to guards, so a stale or foreign ?view= (the Travel tab's 'addresses') never blanks the Overdue tab", () => {
    expect(normalizeOverdueView('bogus')).toBe('guards')
    expect(normalizeOverdueView('addresses')).toBe('guards')
    expect(normalizeOverdueView(undefined)).toBe('guards')
    expect(normalizeOverdueView('detachments')).toBe('detachments')
    expect(normalizeOverdueView(['detachments', 'guards'])).toBe('detachments')
  })
})

describe('parseOverduePerPage', () => {
  it('falls back to 15 for a missing or unlisted size, so a hand-edited ?per_page= never blanks or floods a section', () => {
    expect(parseOverduePerPage(undefined)).toBe(15)
    expect(parseOverduePerPage('5')).toBe(15)
    expect(parseOverduePerPage('1000')).toBe(15)
    expect(parseOverduePerPage('x')).toBe(15)
    expect(parseOverduePerPage('50')).toBe(50)
    expect(parseOverduePerPage(['100', '10'])).toBe(100)
  })
})

describe('registries', () => {
  it('tabs config matches the taxonomy split', () => {
    expect(ACCESSIBILITY_TABS.map((t) => t.id)).toEqual(['overdue', 'submissions', 'travel', 'form', 'flags'])
    expect(OVERDUE_TAXONOMY.map((t) => t.id)).toEqual(['never', 'overdue', 'no_account', 'unlinked'])
    expect(SUBMISSIONS_TAXONOMY.map((t) => t.id)).toEqual(['changed', 'no_changes'])
  })
  it('submissions sections are never bulk-selectable; overdue sections are, except No account (nothing to nudge)', () => {
    expect(SUBMISSIONS_TAXONOMY.every((t) => t.selectable !== true)).toBe(true)
    expect(OVERDUE_TAXONOMY.filter((t) => t.selectable !== true).map((t) => t.id)).toEqual(['no_account'])
  })
  it('pins server pagination', () => {
    expect(SUBMISSIONS_PAGE_SIZE).toBe(25)
  })
})
