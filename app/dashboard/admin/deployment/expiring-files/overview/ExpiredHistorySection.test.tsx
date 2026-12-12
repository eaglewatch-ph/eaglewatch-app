import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { ExpiredHistoryData } from '@/lib/doc201/expired-history'

vi.mock('./ExpiredHistoryTable', () => ({ default: () => <div data-testid="history-table" /> }))
vi.mock('./BacklogTargetControl', () => ({ default: () => null }))

import ExpiredHistorySection from './ExpiredHistorySection'

// The table is mocked, so only the presence of a month matters.
const DATA = { months: ['2026-10'] } as unknown as ExpiredHistoryData

describe('ExpiredHistorySection footnote', () => {
  it('is a "How this is counted" disclosure that starts closed and holds the full text', () => {
    render(<ExpiredHistorySection data={DATA} today="2026-11-14" typeIdByKey={{}} />)
    const box = screen.getByTestId('history-how-counted')
    expect(box.tagName).toBe('DETAILS')
    expect(box).not.toHaveAttribute('open')
    expect(box.querySelector('summary')).toHaveTextContent('How this is counted')
    // The same sentences as before, now inside the disclosure rather than loose under the table.
    const note = screen.getByText(/A locked month is saved at month-end/)
    expect(box).toContainElement(note)
    expect(note).toHaveTextContent(/minimums: renewals before 20 Jul 2026 were not recorded/)
  })

  it('adds the transfer sentence inside it on a detachment page', () => {
    render(
      <ExpiredHistorySection data={DATA} today="2026-11-14" typeIdByKey={{}} scope={{ detachmentId: 'd1', detachmentName: 'Alpha' }} />,
    )
    expect(screen.getByTestId('history-how-counted')).toHaveTextContent(/a transfer moves their whole history with them/)
  })
})
