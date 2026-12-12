import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

const h = vi.hoisted(() => ({ load: vi.fn() }))
vi.mock('@/lib/store-groups/history-actions', () => ({ loadGroupHistory: (id: string) => h.load(id) }))
import GroupHistoryButton from '../GroupHistoryButton'

const RUN = { runId: 'b', at: 'Oct 6, 2026, 9:00 AM', source: 'Rename', actor: 'Ian', lines: ['Group 1 renamed “A” → “B”'] }

describe('GroupHistoryButton', () => {
  it('loads only when opened, then lists runs with their header and a description', async () => {
    h.load.mockResolvedValue({ ok: true, runs: [RUN], truncated: false })
    render(<GroupHistoryButton clientId="ps" />)
    expect(h.load).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Group changes' }))
    await waitFor(() => expect(screen.getByText('Group 1 renamed “A” → “B”')).toBeTruthy())
    expect(h.load).toHaveBeenCalledWith('ps')
    // the run header: when · what kind of change · who
    expect(screen.getByText('Oct 6, 2026, 9:00 AM · Rename · Ian')).toBeTruthy()
    expect(screen.getByText('Group numbers, names and relievers changed for this client, newest first.')).toBeTruthy()
    expect(screen.queryByText('Showing the latest changes only')).toBeNull()
  })
  it('says so when the history was cut at the row cap', async () => {
    h.load.mockResolvedValue({ ok: true, runs: [RUN], truncated: true })
    render(<GroupHistoryButton clientId="ps" />)
    fireEvent.click(screen.getByRole('button', { name: 'Group changes' }))
    await waitFor(() => expect(screen.getByText('Showing the latest changes only')).toBeTruthy())
  })
  it('shows a short error instead of crashing', async () => {
    h.load.mockResolvedValue({ error: 'Forbidden' })
    render(<GroupHistoryButton clientId="ps" />)
    fireEvent.click(screen.getByRole('button', { name: 'Group changes' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain("Couldn't load group changes"))
  })
  it('shows the same error when the action itself rejects (a deploy invalidated the action id)', async () => {
    h.load.mockRejectedValue(new Error('Failed to find Server Action'))
    render(<GroupHistoryButton clientId="ps" />)
    fireEvent.click(screen.getByRole('button', { name: 'Group changes' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain("Couldn't load group changes"))
  })
})
