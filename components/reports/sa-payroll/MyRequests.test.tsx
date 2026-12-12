import { describe, it, expect, expectTypeOf } from 'vitest'
import { render, screen, within } from '@testing-library/react'

// NO mock of reviewer-change: the REAL formatter runs (Codex #3 - a mock hid a signature mismatch). The expected text is read from the real formatter and
// asserted to be the "Approved with change" sentence, so the test neither depends on A's exact wording nor passes vacuously.
import { formatReviewerChange } from '@/lib/sa-payroll/corrections/reviewer-change'
import MyRequests from './MyRequests'
import type { MyRequestListRow } from '@/lib/sa-payroll/corrections/request-state'

const row = (o: Partial<MyRequestListRow> = {}): MyRequestListRow => ({
  id: 'c1', soundoffId: 's1', kind: 'add_end', status: 'requested', requestedAt: '2026-10-20T01:00:00.000Z',
  proposedAt: '2026-10-19T12:00:00.000Z', reviewerProposedAt: null, decidedAt: null, decisionNote: null, targetAt: '2026-10-19T00:00:00.000Z', ...o,
})

describe('MyRequests', () => {
  it('lists each row with duty day, what was asked, status badge, and the reviewer note', () => {
    render(<MyRequests heading="My requests (last 60 days)" known rows={[row({ id: 'a', status: 'rejected', decisionNote: 'Fixed another way.' }), row({ id: 'b', status: 'cancelled' })]} />)
    const items = screen.getAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(within(items[0]).getByText('Declined')).toBeTruthy()
    expect(within(items[0]).getByText(/Fixed another way\./)).toBeTruthy()
    expect(within(items[0]).getByText(/19 Oct/)).toBeTruthy()          // duty day, PHT
    expect(within(items[0]).getByText(/Add an End/)).toBeTruthy()
    expect(within(items[1]).getByText('Withdrawn')).toBeTruthy()
  })
  it('the contract: the real formatter takes nullable times (a compile-time pin; an untimed kind has proposedAt null)', () => {
    expectTypeOf(formatReviewerChange).parameter(0).toEqualTypeOf<{ proposedAt: string | null; reviewerProposedAt: string | null }>()
    expect(formatReviewerChange({ proposedAt: null, reviewerProposedAt: null })).toBeNull()
  })
  it('REAL formatter: shows the reviewer change line only when the time was really changed', () => {
    const asked = '2026-10-19T12:00:00.000Z'
    const applied = '2026-10-19T11:30:00.000Z'
    const sentence = formatReviewerChange({ proposedAt: asked, reviewerProposedAt: applied })
    expect(sentence).toContain('Approved with change')   // not null: the case is not vacuous
    render(<MyRequests heading="h" known rows={[
      row({ id: 'a', status: 'applied', proposedAt: asked, reviewerProposedAt: applied }),
      row({ id: 'b', status: 'applied', proposedAt: asked, reviewerProposedAt: null }),
      row({ id: 'c', status: 'applied', proposedAt: asked, reviewerProposedAt: asked }),   // same instant: no real change
    ]} />)
    const items = screen.getAllByRole('listitem')
    expect(within(items[0]).getByText(sentence as string)).toBeTruthy()
    expect(within(items[1]).queryByText(/Approved with change/)).toBeNull()
    expect(within(items[2]).queryByText(/Approved with change/)).toBeNull()
  })
  it('REAL formatter, untimed kinds: trash / day off (proposedAt null, reviewerProposedAt null) render with no change line, no " at ", and no throw', () => {
    render(<MyRequests heading="h" known rows={[row({ id: 'a', kind: 'trash', status: 'applied', proposedAt: null, reviewerProposedAt: null }), row({ id: 'b', kind: 'mark_day_off', status: 'applied', proposedAt: null, reviewerProposedAt: null })]} />)
    const items = screen.getAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(items[0].textContent).toContain('Move to Trash')
    for (const li of items) { expect(li.textContent).not.toMatch(/ at /); expect(li.textContent).not.toMatch(/Approved with change/) }
  })
  it('REAL formatter, defensive: a reviewer time with no SA time (the database forbids it) renders without a change line instead of throwing', () => {
    render(<MyRequests heading="h" known rows={[row({ kind: 'trash', status: 'applied', proposedAt: null, reviewerProposedAt: '2026-10-19T11:30:00.000Z' })]} />)
    expect(screen.getByRole('listitem').textContent).not.toMatch(/Approved with change/)
  })
  it('kinds without a time do not print " at "', () => {
    render(<MyRequests heading="h" known rows={[row({ kind: 'trash', proposedAt: null })]} />)
    expect(screen.getByRole('listitem').textContent).toContain('Move to Trash')
    expect(screen.getByRole('listitem').textContent).not.toMatch(/ at /)
  })
  it('empty and unknown are different: "No requests" vs a reload hint (a failed read is never an empty list)', () => {
    const { rerender } = render(<MyRequests heading="h" known rows={[]} />)
    expect(screen.getByText('No requests in the last 60 days.')).toBeTruthy()
    rerender(<MyRequests heading="h" known={false} rows={[]} />)
    expect(screen.getByRole('status').textContent).toBe("Couldn't load your requests — reload to retry.")
    expect(screen.queryByText('No requests in the last 60 days.')).toBeNull()
  })
  it('a row with an unreadable duty day still renders', () => {
    render(<MyRequests heading="h" known rows={[row({ targetAt: null })]} />)
    expect(screen.getByRole('listitem').textContent).toContain('Add an End')
  })
})
