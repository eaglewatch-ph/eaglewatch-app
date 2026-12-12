// app/dashboard/admin/clients/detachments/[id]/idofs/IdofEntryForm.picker-sync.test.tsx
//
// The REAL EmployeePicker (not a stand-in input): its hidden inputs are rendered from its own
// state and a chip pick fires no DOM event, so the checklist must resync after the pick commits
// even when the form is already dirty (no parent state change to trigger a render).
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import IdofEntryForm from './IdofEntryForm'
import { etonPosts } from '@/lib/post-proposals/test-fixtures'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('./actions', () => ({ findIdofNumberMatches: vi.fn(async () => ({ foreign: [], foreignTotal: 0, local: [], localTotal: 0 })) }))
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))

const TODAY = '2026-09-24'
afterEach(cleanup)

describe('IdofEntryForm — picker picks reach the checklist', () => {
  it('a Received by chip pick updates the checklist even when the form is already dirty', async () => {
    const { container } = render(
      <IdofEntryForm
        action={vi.fn(async () => ({}))}
        detachmentId="det-1"
        detachmentName="Test Site"
        defaultValues={{ start_date: TODAY }}
        livePosts={etonPosts()}
        ledger={[]}
        todayStr={TODAY}
        previewFailed={false}
        userId="user-1"
        currentUserName="Admin Reyes"
      />,
    )
    const form = container.querySelector('form') as HTMLFormElement
    const checklist = () => screen.getByRole('region', { name: 'Paper trail checklist' })
    const line = () => within(checklist()).getByText('Received by + date').closest('li') as HTMLElement

    // Make the form dirty first, so the pick cannot rely on a dirty flip to re-render the form.
    fireEvent.change(container.querySelector('[name="received_date"]') as HTMLInputElement, { target: { value: '2026-09-21' } })
    expect(form).toHaveAttribute('data-dirty', 'true')
    expect(line()).toHaveTextContent('Missing: Received by + date (name missing)')

    await userEvent.click(screen.getByRole('button', { name: /Me \(Admin Reyes\)/ }))
    expect((container.querySelector('input[name="received_by"]') as HTMLInputElement).value).toBe('Admin Reyes')
    expect(line()).toHaveTextContent('Done: Received by + date')
  })
})
