// components/dashboard/__tests__/ListExportMenu.variants.test.tsx
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const downloadCSV = vi.hoisted(() => vi.fn())
vi.mock('@/lib/dashboard/csv-export', () => ({ downloadCSV }))

import { ListExportMenu } from '@/components/dashboard/ListExportMenu'

type Row = { id: string }
const columns = [{ label: 'ID', field: 'id' as const }]

beforeEach(() => downloadCSV.mockReset())

async function open() {
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: 'Detachments actions' }))
  return user
}

describe('<ListExportMenu> CSV label + variants', () => {
  it('keeps the plain "Download CSV" item for existing callers', async () => {
    render(<ListExportMenu<Row> label="Detachments" csv={{ filename: 'x', columns, rows: [{ id: '1' }] }} />)
    const user = await open()
    await user.click(await screen.findByText('Download CSV'))
    await waitFor(() => expect(downloadCSV).toHaveBeenCalledWith('x', [{ id: '1' }], columns))
  })

  function renderWithVariant() {
    const active = vi.fn(async () => [{ id: 'a' }])
    const all = vi.fn(async () => [{ id: 'a' }, { id: 't' }])
    render(
      <ListExportMenu<Row>
        label="Detachments"
        csv={{ filename: 'detachments-2026-10-09.csv', columns, itemLabel: 'Download CSV (active sites)', fetchRows: active }}
        csvVariants={[{ label: 'Download CSV (incl. terminated)', filename: 'detachments-2026-10-09-all.csv', fetchRows: all }]}
      />,
    )
    return { active, all }
  }

  it('names the default CSV and downloads its own rows', async () => {
    const { active, all } = renderWithVariant()
    const user = await open()
    expect(screen.queryByText('Download CSV')).toBeNull()
    await user.click(await screen.findByText('Download CSV (active sites)'))
    await waitFor(() => expect(downloadCSV).toHaveBeenCalledWith('detachments-2026-10-09.csv', [{ id: 'a' }], columns))
    expect(active).toHaveBeenCalledTimes(1)
    expect(all).not.toHaveBeenCalled()
  })

  it('marks only the item being prepared as busy (labels stay distinct)', async () => {
    let release!: (rows: Row[]) => void
    const pending = vi.fn(() => new Promise<Row[]>((r) => { release = r }))
    render(
      <ListExportMenu<Row>
        label="Detachments"
        csv={{ filename: 'd.csv', columns, itemLabel: 'Download CSV (active sites)', fetchRows: pending }}
        csvVariants={[{ label: 'Download CSV (incl. terminated)', fetchRows: vi.fn(async () => []) }]}
      />,
    )
    const user = await open()
    await user.click(await screen.findByText('Download CSV (active sites)'))
    expect(await screen.findByText('Preparing CSV…')).toBeInTheDocument()
    expect(screen.getAllByText('Preparing CSV…')).toHaveLength(1)
    expect(screen.getByText('Download CSV (incl. terminated)')).toBeInTheDocument()
    release([])
    await waitFor(() => expect(downloadCSV).toHaveBeenCalledTimes(1))
  })

  it('downloads a variant with its own rows and filename', async () => {
    const { active, all } = renderWithVariant()
    const user = await open()
    await user.click(await screen.findByText('Download CSV (incl. terminated)'))
    await waitFor(() => expect(downloadCSV).toHaveBeenCalledWith('detachments-2026-10-09-all.csv', [{ id: 'a' }, { id: 't' }], columns))
    expect(all).toHaveBeenCalledTimes(1)
    expect(active).not.toHaveBeenCalled()
  })
})
