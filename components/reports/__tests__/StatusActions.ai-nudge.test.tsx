// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'

// CiEmailPreviewDialog imports the CI server-actions module (server-only deps);
// the nudge never opens the preview, so a stub is enough. incidentId still flows.
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/actions', () => ({
  getIncidentEmailPreview: vi.fn(async () => ({ error: 'stub' })),
}))

import StatusActions from '../StatusActions'

const action = vi.fn(async () => ({ success: true }))
function setup(extra: Record<string, unknown> = {}) {
  return render(
    <StatusActions currentStatus="resolved" isAdmin canResolve incidentId="c1"
      notificationEmails="ops@example.com" action={action} {...extra} />,
  )
}
function chooseEmailSent() {
  // The admin picks "Reviewed & Email Sent" from the status buttons; the submit
  // button then reads "Save & Send Email".
  fireEvent.click(screen.getByRole('button', { name: /Reviewed & Email Sent/ }))
}

beforeEach(() => { action.mockClear() })
afterEach(() => { cleanup() })

describe('StatusActions — AI suggestions nudge (3a)', () => {
  it('pending suggestions + email_sent: first submit shows the nudge and does NOT send', async () => {
    setup({ aiPendingCount: 2, onReviewAi: vi.fn() })
    chooseEmailSent()
    fireEvent.click(screen.getByRole('button', { name: /Save & Send Email/ }))
    expect(await screen.findByText(/2 AI grammar suggestions on this report haven't been reviewed — send anyway\?/)).toBeTruthy()
    expect(action).not.toHaveBeenCalled()
  })
  it('"Send anyway" submits the form once', async () => {
    setup({ aiPendingCount: 1 })
    chooseEmailSent()
    fireEvent.click(screen.getByRole('button', { name: /Save & Send Email/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Send anyway/ }))
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1))
  })
  it('"Review suggestions" calls onReviewAi and does not send', async () => {
    const onReviewAi = vi.fn()
    setup({ aiPendingCount: 1, onReviewAi })
    chooseEmailSent()
    fireEvent.click(screen.getByRole('button', { name: /Save & Send Email/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Review suggestions/ }))
    expect(onReviewAi).toHaveBeenCalledTimes(1)
    expect(action).not.toHaveBeenCalled()
  })
  it('no pending suggestions ⇒ sends straight away', async () => {
    setup({ aiPendingCount: 0 })
    chooseEmailSent()
    fireEvent.click(screen.getByRole('button', { name: /Save & Send Email/ }))
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1))
  })
  it('an undefined count ⇒ sends straight away (the nudge never blocks)', async () => {
    setup()
    chooseEmailSent()
    fireEvent.click(screen.getByRole('button', { name: /Save & Send Email/ }))
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1))
  })
  it('a non-email status save is never nudged', async () => {
    setup({ aiPendingCount: 3 })
    fireEvent.click(screen.getByRole('button', { name: /Save Status/ }))
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1))
    expect(screen.queryByText(/send anyway/i)).toBeNull()
  })
  it('singular copy for one suggestion; no Review button when onReviewAi is omitted', async () => {
    setup({ aiPendingCount: 1 })
    chooseEmailSent()
    fireEvent.click(screen.getByRole('button', { name: /Save & Send Email/ }))
    expect(await screen.findByText(/1 AI grammar suggestion on this report hasn't been reviewed — send anyway\?/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Review suggestions/ })).toBeNull()
  })
})
