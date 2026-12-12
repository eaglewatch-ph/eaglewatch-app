// uir/__tests__/UirDecisionBar.mcdo.test.tsx — the McDo fields of the single-UIR approve step (plan Task 10). Synthetic data only.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'

const approveUirAction = vi.hoisted(() => vi.fn())
vi.mock('../actions', () => ({ approveUirAction, reviseUirAction: vi.fn(), rejectUirAction: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))

import UirDecisionBar from '../UirDecisionBar'
import IncidentClassificationSelect from '@/components/reports/IncidentClassificationSelect'
import { COLOUR_HINTS } from '@/lib/mcdo-form/colour-hints'
import type { ApprovePreview } from '@/lib/mcdo-form/approve-preview'

const PREVIEW: ApprovePreview = {
  franchise: false,
  roving: false,
  store: { code: '123', name: 'Synthetic Store' },
  colour: 'orange',
  heldType: true,
  aiSuggestedType: 'Burnt Light Bulb',
  defaultStatus: 'FOR FOLLOW-UP',
  typeChoices: [{ colour: 'orange', choices: ['Burnt Light Bulb', 'Broken Chair'] }],
}

beforeEach(() => {
  vi.clearAllMocks()
  approveUirAction.mockResolvedValue({ success: true })
})
afterEach(cleanup)

describe('UirDecisionBar McDo fields', () => {
  it('no preview (another client): no McDo fields and Approve sends an empty form', async () => {
    render(<UirDecisionBar uirId="u1" reviewStatus="pending" canEdit />)
    expect(screen.queryByTestId('mcdo-approve-fields')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(approveUirAction).toHaveBeenCalled())
    expect([...(approveUirAction.mock.calls[0][2] as FormData).keys()]).toEqual([])
  })

  it('sends the AI-suggested type and a changed status with the approval', async () => {
    render(<UirDecisionBar uirId="u1" reviewStatus="pending" canEdit mcdoPreview={PREVIEW} />)
    fireEvent.change(screen.getByLabelText('McDo status of incident'), { target: { value: 'CASE CLOSED' } })
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(approveUirAction).toHaveBeenCalled())
    const fd = approveUirAction.mock.calls[0][2] as FormData
    expect(fd.get('mcdo_status')).toBe('CASE CLOSED')
    expect(fd.get('mcdo_type')).toBe('Burnt Light Bulb')
  })

  it('left alone, only the suggested type travels (the status stays with the rule)', async () => {
    render(<UirDecisionBar uirId="u1" reviewStatus="pending" canEdit mcdoPreview={PREVIEW} />)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(approveUirAction).toHaveBeenCalled())
    const fd = approveUirAction.mock.calls[0][2] as FormData
    expect(fd.get('mcdo_status')).toBeNull()
    expect(fd.get('mcdo_type')).toBe('Burnt Light Bulb')
  })
})

describe('guard form colour picker hint (D6)', () => {
  it('shows the hint for Code Red and Code Orange, nothing for Code Blue', () => {
    const { rerender } = render(<IncidentClassificationSelect defaultCategory="red" />)
    expect(screen.getByTestId('colour-hint').textContent).toBe(COLOUR_HINTS.red)
    rerender(<IncidentClassificationSelect key="o" defaultCategory="orange" />)
    expect(screen.getByTestId('colour-hint').textContent).toBe(COLOUR_HINTS.orange)
    rerender(<IncidentClassificationSelect key="b" defaultCategory="blue" />)
    expect(screen.queryByTestId('colour-hint')).toBeNull()
  })
})
