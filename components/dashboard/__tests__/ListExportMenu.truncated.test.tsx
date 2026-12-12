import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from '@/__tests__/helpers/sonner-mock'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const downloadCSV = vi.fn()
vi.mock('@/lib/dashboard/csv-export', () => ({ downloadCSV: (...a: unknown[]) => downloadCSV(...a) }))

import { ListExportMenu } from '../ListExportMenu'

const columns = [{ label: 'Guard', field: 'guard' as const }]
const ROWS = [{ guard: 'Juan' }]

async function pick(fetchRows: () => Promise<unknown>, extra: Record<string, unknown> = {}) {
  const u = userEvent.setup()
  render(<ListExportMenu label="Movements" csv={{ filename: 'f.csv', columns, fetchRows: fetchRows as never, ...extra }} />)
  await u.click(screen.getByRole('button', { name: 'Movements actions' }))
  return u
}

afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('ListExportMenu capped export', () => {
  it('shows the custom item label', async () => {
    await pick(async () => ROWS, { itemLabel: 'Download CSV (all matching)' })
    expect(await screen.findByRole('menuitem', { name: 'Download CSV (all matching)' })).toBeInTheDocument()
  })

  it('a truncated result still downloads the rows and tells the user it is the first 5,000', async () => {
    const u = await pick(async () => ({ rows: ROWS, truncated: true }), { truncatedNote: 'First 5,000 rows', itemLabel: 'Go' })
    await u.click(await screen.findByRole('menuitem', { name: 'Go' }))
    await waitFor(() => expect(downloadCSV).toHaveBeenCalledWith('f.csv', ROWS, columns))
    expect(toast.warning).toHaveBeenCalledWith('First 5,000 rows')
  })

  it('a complete result and a plain array download without a warning', async () => {
    const u = await pick(async () => ({ rows: ROWS, truncated: false }), { itemLabel: 'Go' })
    await u.click(await screen.findByRole('menuitem', { name: 'Go' }))
    await waitFor(() => expect(downloadCSV).toHaveBeenCalledTimes(1))
    expect(toast.warning).not.toHaveBeenCalled()
  })
})
