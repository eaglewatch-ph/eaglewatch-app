import React from 'react'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/components/ui/load-failed-alert', () => ({ LoadFailedAlert: ({ what }: { what: string }) => <div role="alert">Couldn&apos;t load {what}</div> }))
vi.mock('../prior-employment/actions', () => ({ createPriorEmployment: vi.fn(), updatePriorEmployment: vi.fn(), deletePriorEmployment: vi.fn() }))

import PriorEmploymentEditor from '../prior-employment/PriorEmploymentEditor'

afterEach(cleanup)

// Failure caught: with the previous-employment read failed, the editor showed an add form (or "No previous employment on file")
// beside a list that did not load, so an admin could add a duplicate stint.
describe('PriorEmploymentEditor', () => {
  it('deny: a failed read shows the alert and no add form', () => {
    render(<PriorEmploymentEditor employeeId="e1" rows={null} canEdit />)
    expect(screen.getByText("Couldn't load the previous employment")).toBeTruthy()
    expect(screen.queryByText('Add previous employment')).toBeNull()
    expect(screen.queryByText('No previous employment on file.')).toBeNull()
  })
  it('allow: an empty good read shows the add form and the none-on-file sentence', () => {
    render(<PriorEmploymentEditor employeeId="e1" rows={[]} canEdit />)
    expect(screen.getByText('Add previous employment')).toBeTruthy()
    expect(screen.getByText('No previous employment on file.')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
