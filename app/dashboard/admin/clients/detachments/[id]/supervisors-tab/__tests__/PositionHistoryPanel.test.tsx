import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react'

const refresh = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => refresh, noteServerReached: () => false, UNSAVED_EDITS_TOAST_TEXT: '' }))
vi.mock('../mutations', () => ({ correctPositionPeriods: vi.fn(), addPositionPeriod: vi.fn() }))
vi.mock('../load-actions', () => ({ loadPositionHistory: vi.fn() }))

import PositionHistoryPanel from '../PositionHistoryPanel'
import PositionHistoryList from '@/components/employees/PositionHistoryList'
import { correctPositionPeriods } from '../mutations'
import { loadPositionHistory } from '../load-actions'
import type { PeriodEdit, PositionHistoryRow } from '@/lib/employees/supervisor-periods'

afterEach(cleanup)

const period = (id: number, site: string, started_on: string): PositionHistoryRow => ({
  id, employee_id: 'e1', detachment_id: site, detachment_name: site, position: 'Supervisor', started_on, ended_on: null,
  reason: null, end_reason: null, source: 'app', merged_away: false, evidence_order_id: null, created_at: '2025-01-01T00:00:00Z',
  created_by: null, closed_by: null,
})
const history = (...periods: PositionHistoryRow[]) => ({ periods, joinedOn: '2024-01-01', supervisorSince: '2025-01-01', userNames: {} })

/** What each call sent: the period, the date it expects to find and the date it sets. */
const sent = (call: number) =>
  (vi.mocked(correctPositionPeriods).mock.calls[call][1] as PeriodEdit[]).map((e) => [e.id, e.expected.started_on, e.started_on])

describe('correcting a line that covers two sites', () => {
  // Failure caught: the saved site sent again with its old date, so that every later save is refused as stale.
  it('after one site is refused, sends what is still unsaved and expects the new date of the saved one', async () => {
    vi.mocked(loadPositionHistory)
      .mockResolvedValueOnce(history(period(1, 'North', '2025-01-01'), period(2, 'South', '2025-01-01')))
      .mockResolvedValue(history(period(1, 'North', '2025-02-01'), period(2, 'South', '2025-01-01')))
    vi.mocked(correctPositionPeriods).mockResolvedValue({ ok: true, data: { failed: [{ id: 2, error: 'Not saved. Someone else is saving.' }], reread: false } })
    render(<PositionHistoryPanel detachmentId="North" employeeId="e1" name="Ana Cruz" today="2026-10-14" canEdit onClose={vi.fn()} />)

    fireEvent.click(within(await screen.findByRole('table')).getByRole('button', { name: /^Correct/ }))
    const save = async (from: string, calls: number) => {
      fireEvent.change(screen.getByLabelText('From'), { target: { value: from } })
      await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled())
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(correctPositionPeriods).toHaveBeenCalledTimes(calls))
    }
    await save('2025-02-01', 1)
    expect(sent(0)).toEqual([[1, '2025-01-01', '2025-02-01'], [2, '2025-01-01', '2025-02-01']])
    expect(await screen.findByRole('alert')).toHaveTextContent('Someone else is saving')

    await save('2025-02-01', 2)
    expect(sent(1)).toEqual([[2, '2025-01-01', '2025-02-01']])

    await save('2025-03-01', 3)
    expect(sent(2)).toEqual([[1, '2025-02-01', '2025-03-01'], [2, '2025-01-01', '2025-03-01']])
  })
})

describe('a viewer without the edit right', () => {
  // Failure caught: "Correct" or "Add an earlier position" offered to someone whose save can only be refused.
  it('gets the list only', () => {
    render(<PositionHistoryList history={history(period(1, 'North', '2025-01-01'))} today="2026-10-14" />)
    expect(within(screen.getByRole('table')).getByText('North')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^(Correct|Add an earlier position)/ })).toBeNull()
  })
})
