// @vitest-environment node
import { describe, it, expect } from 'vitest'
import AccessibilityChasePdf, { AccessibilityChaseListPdf, type AccessibilityChasePdfData } from './AccessibilityChasePdf'
import { layoutPages, signOffCount } from '@/lib/doc201/__tests__/pdf-layout'
import { PDF_USABLE_W } from '@/lib/doc201/pdf/Detachment201Pdf'

const site = (name: string, n: number) => ({
  name,
  counts: { noAccount: 1, never: n - 1, expired: 0 },
  guards: Array.from({ length: n }, (_, i) => ({ name: `Guard ${name} ${i}`, code: `C${i}`, reason: i === 0 ? 'No account yet: help them sign up' : 'Never submitted', status: i === 0 ? 'No account' : 'Never submitted', lastConfirmed: '—', expiredOn: '—', expiredAgo: '' })),
})
const data = (detachments: AccessibilityChasePdfData['detachments']): AccessibilityChasePdfData => ({ generatedOn: 'Nov 24, 2026', paper: 'LETTER', detachments })

describe('AccessibilityChasePdf', () => {
  it('prints a cover with no footer, then each detachment from 1 with its own sign-off and footer', async () => {
    const pages = await layoutPages(AccessibilityChasePdf({ data: data([site('Alpha Site', 3), site('Bravo Site', 2)]) }))
    expect(pages).toHaveLength(3)
    expect(pages[0].text.some((t) => /^Page \d+ of \d+$/.test(t))).toBe(false)
    expect(pages[1].rows.map((r) => r.num)).toEqual(['1', '2', '3'])
    expect(pages[2].rows.map((r) => r.num)).toEqual(['1', '2'])
    expect(pages.slice(1).map(signOffCount)).toEqual([1, 1])
    expect(pages[1].header).toEqual(['#', 'Guard', 'Code', 'Last confirmed', 'Expired', 'Reason', 'Spoken to'])
    expect(pages[1].text).toContain('Never submitted')
    expect(pages[2].text.at(-2)).toBe('Bravo Site')
  }, 60000)

  // Catches: the new date columns pushing the row past the page edge (or leaving a gap), on either paper size.
  it.each(['LETTER', 'LEGAL'] as const)('the seven columns sum to the usable width on %s, and an expired row keeps its date and "days ago"', async (paper) => {
    const expired = { name: 'Dela Cruz', code: '1', reason: 'Expired', status: 'Expired', lastConfirmed: 'Oct 12, 2026', expiredOn: 'Oct 27, 2026', expiredAgo: '28 days ago' }
    const d = { ...data([{ name: 'Alpha Site', counts: { noAccount: 0, never: 0, expired: 1 }, guards: [expired] }]), paper }
    const pages = await layoutPages(AccessibilityChasePdf({ data: d }))
    expect(pages[0].rows[0].columnWidths).toHaveLength(7)
    expect(pages[0].rows[0].columnWidths.reduce((a, b) => a + b, 0)).toBeCloseTo(PDF_USABLE_W, 1)
    expect(pages[0].text).toEqual(expect.arrayContaining(['Oct 12, 2026', 'Oct 27, 2026', '28 days ago', 'Expired']))
    const list = await layoutPages(AccessibilityChaseListPdf({ data: d }))
    expect(list[0].header).toEqual(['#', 'Guard - Detachment', 'Code', 'Last confirmed', 'Expired', 'Reason', 'Spoken to'])
  }, 60000)

  it('a single detachment prints no cover page', async () => {
    const pages = await layoutPages(AccessibilityChasePdf({ data: data([site('Alpha Site', 2)]) }))
    expect(pages).toHaveLength(1)
    expect(pages[0].rows).toHaveLength(2)
  }, 30000)

  it('the one-list layout is one table with "Guard - Detachment" cells', async () => {
    const pages = await layoutPages(AccessibilityChaseListPdf({ data: data([site('Alpha Site', 2), site('Bravo Site', 2)]) }))
    expect(pages).toHaveLength(1)
    expect(pages[0].header[1]).toBe('Guard - Detachment')
    expect(pages[0].rows.map((r) => r.name)).toEqual(['Guard Alpha Site 0 - Alpha Site', 'Guard Alpha Site 1 - Alpha Site', 'Guard Bravo Site 0 - Bravo Site', 'Guard Bravo Site 1 - Bravo Site'])
  }, 30000)
})
