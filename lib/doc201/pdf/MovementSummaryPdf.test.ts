// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { renderToBuffer } from '@react-pdf/renderer'
import MovementSummaryPdf, { type MovementSummaryPdfData } from './MovementSummaryPdf'
import { computeMovementSummary } from '@/lib/doc201/movement'

describe('MovementSummaryPdf', () => {
  it('renders a non-empty PDF buffer for a real computeMovementSummary output', async () => {
    const summary = computeMovementSummary(
      { totalExpired: 5181 },
      { totalExpired: 5178 },
      [
        { kind: 'renewed', employeeId: 'g1', oldExpiry: '2026-05-01', newExpiry: '2027-05-01' },
        { kind: 'newly_expired', employeeId: 'g2', oldExpiry: '2026-07-15', newExpiry: '2026-07-15' },
      ],
      '2026-08-01',
    )
    const data: MovementSummaryPdfData = {
      generatedOn: '2026-08-01',
      prevLabel: '2026-07-16',
      currLabel: '2026-08-01',
      summary,
    }
    const buf = await renderToBuffer(MovementSummaryPdf({ data }))
    expect(buf.length).toBeGreaterThan(1000)
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
  }, 20000)

  // Failure caught: the download crashing for a pair of imports where one total could not be counted (#829).
  it('renders when one total could not be counted', async () => {
    const summary = computeMovementSummary({ totalExpired: 5181 }, { totalExpired: null }, [], '2026-08-01')
    const data: MovementSummaryPdfData = { generatedOn: '2026-08-01', prevLabel: '2026-07-16', currLabel: '2026-08-01', summary }
    const buf = await renderToBuffer(MovementSummaryPdf({ data }))
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
  }, 20000)
})

