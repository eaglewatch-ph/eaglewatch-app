import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

const years = vi.fn()
vi.mock('../fill-rate-queries', () => ({
  listFillRateYearsWithData: (...a: unknown[]) => years(...a),
}))
vi.mock('../FillRateHeatmap', () => ({
  default: ({ year }: { year: number }) => <div data-testid="heatmap">{year}</div>,
}))

import FillRateBody from '../FillRateBody'

afterEach(() => { cleanup(); vi.clearAllMocks() })
const base = { detachmentId: 'd1', detachmentName: 'Eton', yearNow: 2026, period: undefined as string | undefined }

async function mount(over: Partial<Parameters<typeof FillRateBody>[0]> = {}) {
  const ui = await FillRateBody({ ...base, year: 2026, ...over })
  return render(ui)
}

describe('FillRateBody', () => {
  it('hides empty years; keeps the strip when 2+ remain, and links keep tab=manhours + #fill-rate', async () => {
    years.mockResolvedValue(new Set([2025]))
    await mount()
    expect(screen.getByRole('link', { name: '2025' })).toHaveAttribute('href', '?tab=manhours&fr_year=2025#fill-rate')
    expect(screen.queryByRole('link', { name: '2024' })).toBeNull()
  })
  it('renders no strip at all when only one year is left', async () => {
    years.mockResolvedValue(new Set())
    await mount()
    expect(screen.queryByRole('link', { name: '2026' })).toBeNull()
    expect(screen.getByTestId('heatmap')).toHaveTextContent('2026')
  })
  it('keeps ?period= on year links', async () => {
    years.mockResolvedValue(new Set([2025]))
    await mount({ period: 'p-9' })
    expect(screen.getByRole('link', { name: '2025' })).toHaveAttribute('href', '?tab=manhours&period=p-9&fr_year=2025#fill-rate')
  })
})
