import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

const updateUir = vi.hoisted(() => vi.fn())
vi.mock('../actions', () => ({ updateUir }))
vi.mock('@/components/reports/IncidentClassificationSelect', () => ({ default: () => null }))

import UirReviewForm, { type UirDetail } from '../UirReviewForm'

const uir: UirDetail = {
  id: 'u1', review_status: 'pending', incident_date: '2026-01-15T02:00:00Z', incident_type: null, risk_category: null,
  who_text: null, what_text: 'old what', when_text: null, where_text: null, why_text: null, how_text: null,
  actions_taken: null, agency_notified: false, guard_controllable: null, email_recipients: null, reviewer_notes: null, narrative_rev: 1,
}
const what = () => document.querySelector<HTMLTextAreaElement>('textarea[name="what_text"]')!
const submit = () => fireEvent.submit(what().form!)

beforeEach(() => updateUir.mockReset())

describe('UirReviewForm save lifecycle', () => {
  it('a conflict refusal keeps the user text in the textarea', async () => {
    updateUir.mockResolvedValue({ error: 'The incident text was changed since you opened this…' })
    render(<UirReviewForm uir={uir} canApprove canEdit />)
    fireEvent.input(what(), { target: { value: 'my careful edit' } })
    submit()
    await waitFor(() => expect(screen.getByText(/changed since you opened/)).toBeTruthy())
    expect(what().value).toBe('my careful edit')
  })
  it('a success shows the saved text and new bases', async () => {
    updateUir.mockResolvedValue({ success: true, narrativeRev: 2, narrative: { what_text: 'my careful edit' } })
    render(<UirReviewForm uir={uir} canApprove canEdit />)
    fireEvent.input(what(), { target: { value: 'my careful edit' } })
    submit()
    await waitFor(() => expect(document.querySelector<HTMLInputElement>('input[name="__narrative_rev"]')!.value).toBe('2'))
    expect(what().value).toBe('my careful edit')
  })
})
