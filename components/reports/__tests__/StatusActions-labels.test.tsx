import { describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'

vi.mock('@/components/reports/CiEmailPreviewDialog', () => ({ default: () => null }))

import StatusActions from '../StatusActions'

const action = vi.fn(async () => ({}))

describe('StatusActions — labelled fields (P3-20)', () => {
  it('non-admin: Resolution Notes is labelled', () => {
    render(<StatusActions currentStatus="unresolved" isAdmin={false} canResolve action={action} />)
    expect(screen.getByLabelText('Resolution Notes (optional)').getAttribute('name')).toBe('resolution_notes')
  })

  it('admin: status buttons form a named group with aria-pressed', () => {
    render(<StatusActions currentStatus="resolved" isAdmin canResolve action={action} />)
    const group = screen.getByRole('group', { name: 'Status' })
    const resolved = within(group).getByRole('button', { name: 'Resolved' })
    const sent = within(group).getByRole('button', { name: 'Reviewed & Email Sent' })
    expect(resolved.getAttribute('aria-pressed')).toBe('true')
    expect(sent.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(sent)
    expect(sent.getAttribute('aria-pressed')).toBe('true')
    expect(resolved.getAttribute('aria-pressed')).toBe('false')
  })

  it('admin: Reviewer Notes and To / CC / BCC are labelled', () => {
    render(<StatusActions currentStatus="resolved" isAdmin canResolve notificationEmails="a@x.com" action={action} />)
    expect(screen.getByLabelText('Reviewer Notes (optional)').getAttribute('name')).toBe('reviewer_notes')
    fireEvent.click(screen.getByRole('button', { name: 'Reviewed & Email Sent' }))
    expect(screen.getByLabelText('Email will be sent to these recipients (To)').getAttribute('name')).toBe('notification_emails')
    expect(screen.getByLabelText('CC (optional)').getAttribute('name')).toBe('cc_emails')
    expect(screen.getByLabelText('BCC (optional)').getAttribute('name')).toBe('bcc_emails')
  })

  it('two instances on one page get distinct ids (detail page + quick-look sheet)', () => {
    render(<>
      <StatusActions currentStatus="resolved" isAdmin canResolve action={action} />
      <StatusActions currentStatus="resolved" isAdmin canResolve action={action} />
    </>)
    const [a, b] = screen.getAllByLabelText('Reviewer Notes (optional)')
    expect(a.id).not.toBe('')
    expect(a.id).not.toBe(b.id)
  })
})
