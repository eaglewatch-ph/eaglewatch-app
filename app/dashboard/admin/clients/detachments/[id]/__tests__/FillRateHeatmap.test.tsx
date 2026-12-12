import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

const rowsFor = vi.fn()
vi.mock('../fill-rate-queries', () => ({
  listDetachmentFillRateForYear: (...a: unknown[]) => rowsFor(...a),
}))
vi.mock('@/components/admin/profile/DetachmentFillRateHeatmap', () => ({
  default: ({ year }: { year: number }) => <div data-testid="heatmap">{year}</div>,
}))

import FillRateHeatmap from '../FillRateHeatmap'

afterEach(() => { cleanup(); vi.clearAllMocks() })
const props = { detachmentId: 'd1', detachmentName: 'Eton', year: 2026 }

describe('FillRateHeatmap', () => {
  it('an empty year prints a sentence instead of a blank grid', async () => {
    rowsFor.mockResolvedValue([{ dateIso: '2026-01-02', required: 0, actual: 0 }])
    render(await FillRateHeatmap(props))
    expect(screen.getByText('No fill-rate data for 2026 yet.')).toBeInTheDocument()
    expect(screen.queryByTestId('heatmap')).toBeNull()
  })
  it('a year with anyone required or present renders the grid', async () => {
    rowsFor.mockResolvedValue([{ dateIso: '2026-01-02', required: 2, actual: 0 }])
    render(await FillRateHeatmap(props))
    expect(screen.getByTestId('heatmap')).toHaveTextContent('2026')
  })
})
