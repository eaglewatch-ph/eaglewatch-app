// Ratchet on the guide's in-app links: every one opens a real page, a ?file= deep link is one the portal parses,
// and the literal hrefs stay in step with quickFileHref (the content keeps them as plain strings).
import { describe, expect, it } from 'vitest'
import { PAGE_ROUTES } from '@/lib/nav/breadcrumbs/page-routes.generated'
import { QUICK_FILE_PARAM, parseQuickFileDeepLink, quickFileHref, type QuickFileDeepLinkKey } from '@/lib/quick-file/deep-link'
import { SECTIONS, type Block } from '../guard-guide'

const LINKS = SECTIONS.flatMap((s) =>
  (s.blocks as readonly Block[]).flatMap((b) => (b.type === 'appLink' ? [{ section: s, link: b }] : [])),
)

describe('guide app links', () => {
  it('finds the links (anti-blindness)', () => {
    expect(LINKS.length).toBeGreaterThanOrEqual(10)
  })

  it.each(LINKS.map((l) => [l.section.id, l.link.href, l] as const))('%s -> %s opens a real page', (_id, href) => {
    expect(PAGE_ROUTES).toContain(href.split('?')[0])
  })

  it('every ?file= value parses, and the literal href equals quickFileHref', () => {
    // Only quick-file deep links: a ?tab= link (the supervisor Licences list) is a plain page link.
    const filed = LINKS.filter((l) => new URL(l.link.href, 'http://x').searchParams.has(QUICK_FILE_PARAM))
    expect(filed.length).toBeGreaterThan(0)
    for (const { link } of filed) {
      const key = new URL(link.href, 'http://x').searchParams.get(QUICK_FILE_PARAM)
      expect(parseQuickFileDeepLink(key)).not.toBeNull()
      expect(link.href).toBe(quickFileHref(key as QuickFileDeepLinkKey))
    }
  })

  it('every link in a supervisor section is a supervisor link', () => {
    for (const { section, link } of LINKS) {
      if (section.audience === 'supervisor') expect(link.for, `${section.id}: ${link.label}`).toBe('supervisor')
    }
  })

  it('guard links point only at guard pages', () => {
    for (const { link } of LINKS) {
      // The one other guard page: My Documents, where a guard files the photo of a renewed licence (also the href of the guard's licence notice).
      if (link.for === 'guard') expect(link.href.startsWith('/dashboard/reports/guard/') || link.href === '/dashboard/documents').toBe(true)
    }
  })

  it('notes are additive: no link tells the reader the text/form is no longer needed', () => {
    for (const { link } of LINKS) expect(link.note ?? '').not.toMatch(/instead of|no need|skip the/i)
  })
})
