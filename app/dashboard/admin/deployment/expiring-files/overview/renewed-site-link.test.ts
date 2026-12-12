import { describe, expect, it } from 'vitest'
import { RENEWED_SITE_LINK_TEXT, drillSiteName, renewedSiteHref } from './renewed-site-link'

describe('renewedSiteHref', () => {
  it('sets sel and lands on By detachment, keeping the Renewed state and the cross-tab scope', () => {
    const href = renewedSiteHref('rw=30&rpage=2&rsort=guard%3Aasc&detachment=d9&guard=g1', 'd1')
    expect(href.endsWith('#by-detachment')).toBe(true)
    const params = new URLSearchParams(href.slice(1, href.indexOf('#')))
    expect(params.get('sel')).toBe('d1')
    expect(params.get('rw')).toBe('30')
    expect(params.get('rpage')).toBe('2')
    expect(params.get('rsort')).toBe('guard:asc')
    expect(params.get('detachment')).toBe('d9')
    expect(params.get('guard')).toBe('g1')
  })

  it('replaces an earlier sel rather than adding a second one', () => {
    const href = renewedSiteHref('sel=old&x=1', 'new')
    expect(href).toBe('?sel=new&x=1#by-detachment')
  })

  it('works from an empty query string', () => {
    expect(renewedSiteHref('', 'd1')).toBe('?sel=d1#by-detachment')
  })

  it('the link text does not claim the site still has expired documents', () => {
    expect(RENEWED_SITE_LINK_TEXT).toBe('Expired documents at this site')
    expect(RENEWED_SITE_LINK_TEXT.toLowerCase()).not.toContain('still')
  })
})

describe('drillSiteName', () => {
  const ranked = [{ detachmentId: 'd1', detachmentName: 'Alpha' }]
  it('uses the ranked row name', () => {
    expect(drillSiteName(ranked, 'd1', 'd1', 'Server name')).toBe('Alpha')
  })
  it('a site not in the ranked rows uses the name the server resolved for the deep link', () => {
    expect(drillSiteName(ranked, 'd2', 'd2', 'Bravo')).toBe('Bravo')
  })
  it('falls back to the generic word only when nothing names the site', () => {
    expect(drillSiteName(ranked, 'd2', 'd2', null)).toBe('Detachment')
    expect(drillSiteName(ranked, 'd3', 'd2', 'Bravo')).toBe('Detachment')
  })
})
