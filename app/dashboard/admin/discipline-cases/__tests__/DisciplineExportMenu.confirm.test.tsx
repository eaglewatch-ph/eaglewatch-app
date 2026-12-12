import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { deferred, dialog, dialogBtn, nextRedirect } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const downloadCSV = vi.fn()
vi.mock('@/lib/dashboard/csv-export', () => ({ downloadCSV: (...a: unknown[]) => downloadCSV(...a) }))

import { DisciplineExportMenu } from '../DisciplineExportMenu'

const columns = [{ header: 'Guard', value: (r: { guard: string }) => r.guard }]
const ROWS = [{ guard: 'Juan' }, { guard: 'Maria' }]
const exportAction = vi.fn()
const user = () => userEvent.setup()

function renderMenu() {
  return render(
    <DisciplineExportMenu
      label="Discipline cases"
      columns={columns as never}
      filename="discipline-cases"
      today="2026-10-07"
      months={12}
      exportAction={exportAction as never}
    />,
  )
}
// The menu stays open after a CSV pick (preventDefault) — open it only when it is not already.
async function csvItem(u: ReturnType<typeof user>, name: RegExp) {
  if (!screen.queryByRole('menu')) await u.click(screen.getByRole('button', { name: 'Discipline cases actions' }))
  return screen.findByRole('menuitem', { name })
}
const CURRENT = /CSV — current view|Preparing CSV…/
const TRUNCATED_TITLE = 'Download the partial CSV anyway?'

beforeEach(() => {
  exportAction.mockResolvedValue({ rows: ROWS, truncated: false })
  window.confirm = vi.fn(() => true)
  window.alert = vi.fn()
  window.history.replaceState(null, '', '/dashboard/admin/discipline-cases?tab=deviation&q=juan')
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('DisciplineExportMenu CSV export', () => {
  it('an ordinary export downloads straight away: no dialog, no native prompt, menu re-enabled', async () => {
    const u = user()
    renderMenu()
    await u.click(await csvItem(u, CURRENT))
    await waitFor(() => expect(downloadCSV).toHaveBeenCalledTimes(1))
    expect(downloadCSV).toHaveBeenCalledWith('discipline-cases-filtered-2026-10-07.csv', ROWS, columns)
    expect(exportAction).toHaveBeenCalledWith({ months: '12', tab: 'deviation', q: 'juan' }, 'current')
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(window.confirm).not.toHaveBeenCalled()
    expect(await screen.findByRole('menuitem', { name: 'CSV — current view' })).toBeInTheDocument()
  })

  it('the "all in window" scope downloads an unsuffixed file for the whole window', async () => {
    const u = user()
    renderMenu()
    await u.click(await csvItem(u, /CSV — all in window/))
    await waitFor(() => expect(downloadCSV).toHaveBeenCalledTimes(1))
    expect(downloadCSV).toHaveBeenCalledWith('discipline-cases-2026-10-07.csv', ROWS, columns)
    expect(exportAction).toHaveBeenCalledWith({ months: '12' }, 'all')
  })

  it('a second pick while the first fetch is in flight does not start another fetch', async () => {
    const slow = deferred<unknown>()
    exportAction.mockReturnValue(slow.promise)
    const u = user()
    renderMenu()
    await u.click(await csvItem(u, CURRENT))
    expect(await screen.findByRole('menuitem', { name: 'Preparing CSV…' })).toBeInTheDocument()
    await u.click(screen.getByRole('menuitem', { name: 'Preparing CSV…' }))
    expect(exportAction).toHaveBeenCalledTimes(1)
    slow.resolve({ rows: ROWS, truncated: false })
    await waitFor(() => expect(downloadCSV).toHaveBeenCalledTimes(1))
  })

  it('a truncated export asks first (in-app dialog, never window.confirm) and downloads nothing yet', async () => {
    exportAction.mockResolvedValue({ rows: ROWS, truncated: true })
    const u = user()
    renderMenu()
    await u.click(await csvItem(u, CURRENT))
    const dlg = await dialog()
    expect(dlg).toHaveTextContent(TRUNCATED_TITLE)
    expect(dlg).toHaveTextContent('This export reached the 5,000-rows-per-type cap, so the oldest cases in the window are not included.')
    expect(await dialogBtn('Export anyway')).toBeEnabled()
    expect(window.confirm).not.toHaveBeenCalled()
    expect(downloadCSV).not.toHaveBeenCalled()
  })

  it('Confirm downloads the stored partial rows once, closes the dialog and frees the menu', async () => {
    exportAction.mockResolvedValue({ rows: ROWS, truncated: true })
    const u = user()
    renderMenu()
    await u.click(await csvItem(u, /CSV — all in window/))
    await u.click(await dialogBtn('Export anyway'))
    await waitFor(() => expect(downloadCSV).toHaveBeenCalledTimes(1))
    expect(downloadCSV).toHaveBeenCalledWith('discipline-cases-2026-10-07.csv', ROWS, columns)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(exportAction).toHaveBeenCalledTimes(1)
    // busy cleared: the next pick fetches again
    exportAction.mockResolvedValue({ rows: ROWS, truncated: false })
    await u.click(await csvItem(u, /CSV — all in window/))
    await waitFor(() => expect(exportAction).toHaveBeenCalledTimes(2))
  })

  it('Cancel downloads nothing and re-enables the menu', async () => {
    exportAction.mockResolvedValue({ rows: ROWS, truncated: true })
    const u = user()
    renderMenu()
    await u.click(await csvItem(u, CURRENT))
    await u.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(downloadCSV).not.toHaveBeenCalled()
    exportAction.mockResolvedValue({ rows: ROWS, truncated: false })
    await u.click(await csvItem(u, /CSV — current view/))
    await waitFor(() => expect(exportAction).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(downloadCSV).toHaveBeenCalledTimes(1))
  })

  it('Escape downloads nothing and re-enables the menu', async () => {
    exportAction.mockResolvedValue({ rows: ROWS, truncated: true })
    const u = user()
    renderMenu()
    await u.click(await csvItem(u, CURRENT))
    await dialog()
    await u.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(downloadCSV).not.toHaveBeenCalled()
    exportAction.mockResolvedValue({ rows: ROWS, truncated: false })
    await u.click(await csvItem(u, /CSV — current view/))
    await waitFor(() => expect(exportAction).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(downloadCSV).toHaveBeenCalledTimes(1))
  })

  it('a second pick while the dialog is open does not start another fetch', async () => {
    exportAction.mockResolvedValue({ rows: ROWS, truncated: true })
    const u = user()
    renderMenu()
    await u.click(await csvItem(u, CURRENT))
    await dialog()
    // The menu sits behind the modal; drive the item directly (pointer events are blocked for a real user).
    const item = screen.getByRole('menuitem', { name: CURRENT, hidden: true })
    item.click()
    expect(exportAction).toHaveBeenCalledTimes(1)
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1)
  })

  it('a rejected fetch toasts a generic error (no native alert), downloads nothing and frees the menu', async () => {
    exportAction.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    const u = user()
    renderMenu()
    await u.click(await csvItem(u, CURRENT))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not prepare the export. Please try again.'))
    expect(window.alert).not.toHaveBeenCalled()
    expect(downloadCSV).not.toHaveBeenCalled()
    await u.click(await csvItem(u, /CSV — current view/))
    await waitFor(() => expect(downloadCSV).toHaveBeenCalledTimes(1))
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast, nothing downloaded', async () => {
    exportAction.mockRejectedValueOnce(nextRedirect())
    const u = user()
    renderMenu()
    await u.click(await csvItem(u, CURRENT))
    await waitFor(() => expect(exportAction).toHaveBeenCalledTimes(1))
    await screen.findByRole('menuitem', { name: 'CSV — current view' })
    expect(toast.error).not.toHaveBeenCalled()
    expect(downloadCSV).not.toHaveBeenCalled()
  })

  it('a download failure after Confirm toasts the error and still frees the menu', async () => {
    exportAction.mockResolvedValue({ rows: ROWS, truncated: true })
    downloadCSV.mockImplementationOnce(() => { throw new Error('blob failed') })
    const u = user()
    renderMenu()
    await u.click(await csvItem(u, CURRENT))
    await u.click(await dialogBtn('Export anyway'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not prepare the export. Please try again.'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    exportAction.mockResolvedValue({ rows: ROWS, truncated: false })
    await u.click(await csvItem(u, /CSV — current view/))
    await waitFor(() => expect(exportAction).toHaveBeenCalledTimes(2))
  })
})
