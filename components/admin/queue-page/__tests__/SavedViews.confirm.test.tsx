import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import type { SavedViewsPayload } from '@/lib/queue-views/types'

const toastError = vi.fn()
vi.mock('sonner', () => ({ toast: { error: (...a: unknown[]) => toastError(...a), success: vi.fn() } }))
const deleteSavedView = vi.fn()
const listSavedViews = vi.fn()

vi.mock('@/lib/queue-views/saved-views-actions', () => ({
  listSavedViews: (...a: unknown[]) => listSavedViews(...a),
  createSavedView: vi.fn(),
  deleteSavedView: (...a: unknown[]) => deleteSavedView(...a),
  setTeamDefault: vi.fn(),
  setPersonalDefault: vi.fn(),
}))
vi.mock('@/lib/use-url-params', () => ({
  useUrlParams: () => ({
    readParams: () => new URLSearchParams(),
    writeParams: vi.fn(),
    hrefWith: () => '/x',
  }),
}))

import SavedViews from '@/components/admin/queue-page/SavedViews'
import { dialog } from '@/__tests__/helpers/confirm-dialog'

const PAYLOAD: SavedViewsPayload = {
  personal: [{ id: 'v1', page_key: 'k', name: 'Night shift', query: 'a=1', scope: 'personal', owner_id: 'u', is_team_default: false }],
  shared: [],
  teamDefaultId: null,
  personalDefaultId: null,
  canManageShared: false,
}

async function openAndClickDelete() {
  render(<SavedViews storageKey="k" />)
  fireEvent.click(screen.getByRole('button', { name: /Views/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'Delete view Night shift' }))
}

beforeEach(() => {
  listSavedViews.mockResolvedValue(PAYLOAD)
  deleteSavedView.mockResolvedValue({ ok: true })
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('SavedViews delete confirmation', () => {
  it('uses an in-app alertdialog, not window.confirm, and does not delete yet', async () => {
    await openAndClickDelete()
    expect(await dialog()).toBeInTheDocument()
    expect(window.confirm).not.toHaveBeenCalled()
    expect(deleteSavedView).not.toHaveBeenCalled()
  })

  it('deletes only after the confirm button is clicked', async () => {
    await openAndClickDelete()
    await dialog()
    expect(deleteSavedView).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(deleteSavedView).toHaveBeenCalledWith('v1'))
    expect(deleteSavedView).toHaveBeenCalledTimes(1)
  })

  it('does not delete on Cancel', async () => {
    await openAndClickDelete()
    await dialog()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(deleteSavedView).not.toHaveBeenCalled()
  })

  it('does not delete on Escape', async () => {
    await openAndClickDelete()
    const dlg = await dialog()
    fireEvent.keyDown(dlg, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(deleteSavedView).not.toHaveBeenCalled()
  })
})

describe('SavedViews action errors', () => {
  it('shows a failed delete as a toast and never calls window.alert', async () => {
    const alertSpy = vi.fn(); window.alert = alertSpy
    deleteSavedView.mockResolvedValue({ error: 'Not allowed' })
    await openAndClickDelete()
    await dialog()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Not allowed'))
    expect(alertSpy).not.toHaveBeenCalled()
  })
})
