import { describe, expect, it } from 'vitest'
import { SERVER_TABS, SERVER_TAB_SLUG, normalizeTabParam, serverTabSlugFromParam } from '../profile-tabs'

// Failure caught: a `?tab=` value the client frame accepts (a display label or
// dashed label) activates the tab but the server loader never loads its
// panel, so the person sees "Loading" forever.
describe('profile tab params', () => {
  it.each([...SERVER_TABS])('%s resolves identically from label, dashed label and slug', (label) => {
    const slug = SERVER_TAB_SLUG[label]
    const dashed = label.toLowerCase().replace(/\s+/g, '-')
    for (const raw of [label, label.toUpperCase(), dashed, slug]) {
      expect(normalizeTabParam(raw)).toBe(label)
      expect(serverTabSlugFromParam(raw)).toBe(slug)
    }
  })

  it('maps the label AWOL to the awol-cases panel', () => {
    expect(serverTabSlugFromParam('AWOL')).toBe('awol-cases')
    expect(serverTabSlugFromParam('Offenses & Warnings')).toBe('offenses')
    expect(serverTabSlugFromParam('201 Files')).toBe('documents')
    // An old bookmark with the pre-rename label must still open the tab.
    expect(serverTabSlugFromParam('Documents & Expiries')).toBe('documents')
  })

  it('does not load a server panel for client-only or unknown tabs', () => {
    expect(serverTabSlugFromParam('Personal')).toBeNull()
    expect(serverTabSlugFromParam('nonsense')).toBeNull()
    expect(serverTabSlugFromParam(null)).toBeNull()
  })
})
