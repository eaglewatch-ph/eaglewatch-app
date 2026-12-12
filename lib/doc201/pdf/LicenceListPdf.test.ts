// @vitest-environment node
import { describe, expect, it } from 'vitest'
import LicenceListPdf, { renderLicenceListPdf } from './LicenceListPdf'
import { layoutPages } from '../__tests__/pdf-layout'
import { DET_B, TODAY, licenceRow, noDateRow } from '../__tests__/licence-rows-fixture'

const meta = { title: 'Security licences', scopeLine: 'Expired licences', today: TODAY, generatedAt: 'Nov 14, 2026, 9:00 AM' }
const render = (rows: ReturnType<typeof licenceRow>[]) => layoutPages(LicenceListPdf({ rows, meta }))
const textOf = async (rows: ReturnType<typeof licenceRow>[]) => (await render(rows)).flatMap((p) => p.text)

describe('LicenceListPdf', () => {
  const rows = [
    licenceRow(1, { detachmentId: null, detachmentName: null }),
    licenceRow(2, { detachmentId: DET_B, detachmentName: 'Bravo Site' }),
    licenceRow(3),
  ]

  it('groups in detachment-name order with "No detachment" last, and carries the title block', async () => {
    const text = await textOf(rows)
    const at = (s: string) => text.findIndex((t) => t.includes(s))
    expect(at('Alpha Site')).toBeGreaterThan(-1)
    expect(at('Alpha Site')).toBeLessThan(at('Bravo Site'))
    expect(at('Bravo Site')).toBeLessThan(at('No detachment'))
    expect(text.some((t) => t.includes('Security licences'))).toBe(true)
    expect(text.some((t) => t.includes('Expired licences'))).toBe(true)
    expect(text.some((t) => t.includes('3 guards'))).toBe(true)
  }, 30000)

  it('the off-duty marker and the in-review note appear for an on-duty expired guard, not for a reserve one', async () => {
    const on = await textOf([licenceRow(1, { renewalInReview: true })])
    expect(on.some((t) => t.includes('Expired — should be off duty'))).toBe(true)
    expect(on.some((t) => t.includes('renewal in review — waiting for HR approval'))).toBe(true)
    const off = await textOf([licenceRow(2, { status: 'reserve' }), licenceRow(3, { licenceExpiryDate: TODAY })])
    expect(off.some((t) => t.includes('should be off duty'))).toBe(false)
  }, 30000)

  it('the markerless-submission flag prints, and an empty list is a valid page', async () => {
    expect((await textOf([licenceRow(1, { submissionMarkerMissing: true })])).some((t) => t.includes('Submission pending — marker missing'))).toBe(true)
    expect((await textOf([])).some((t) => t.includes('No licences match this list.'))).toBe(true)
  }, 30000)

  it('a guard with no licence date prints "No licence date", no days text and no off-duty marker', async () => {
    const text = await textOf([noDateRow(1), noDateRow(2, { status: 'reserve' })])
    expect(text.filter((t) => t.includes('No licence date'))).toHaveLength(2)
    expect(text.some((t) => t.includes('should be off duty'))).toBe(false)
    expect(text.some((t) => t.includes('ago') || t.includes('Invalid'))).toBe(false)
    const buf = await renderLicenceListPdf([noDateRow(1)], { ...meta, scopeLine: 'Guards with no licence date' })
    expect(buf.subarray(0, 5).toString()).toBe('%PDF-')
  }, 30000)

  it('renders a real PDF buffer', async () => {
    const buf = await renderLicenceListPdf(rows, meta)
    expect(buf.subarray(0, 5).toString()).toBe('%PDF-')
  }, 30000)
})
