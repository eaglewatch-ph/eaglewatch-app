import { describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'

vi.mock('@/components/reports/CiEmailPreviewDialog', () => ({ default: () => null }))

import ResendEmailForm from '../ResendEmailForm'

const action = vi.fn(async () => ({}))

describe('ResendEmailForm — labelled fields (P3-20)', () => {
  it('the Show/Hide toggle reports aria-expanded', () => {
    render(<ResendEmailForm notificationEmails="a@x.com" action={action} />)
    const toggle = screen.getByRole('button', { name: 'Show' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(screen.getByRole('button', { name: 'Hide' }).getAttribute('aria-expanded')).toBe('true')
  })

  it('To / CC / BCC are labelled', () => {
    render(<ResendEmailForm notificationEmails="a@x.com" action={action} />)
    fireEvent.click(screen.getByRole('button', { name: 'Show' }))
    expect(screen.getByLabelText('To').getAttribute('name')).toBe('notification_emails')
    expect(screen.getByLabelText('CC (optional)').getAttribute('name')).toBe('cc_emails')
    expect(screen.getByLabelText('BCC (optional)').getAttribute('name')).toBe('bcc_emails')
  })
})
