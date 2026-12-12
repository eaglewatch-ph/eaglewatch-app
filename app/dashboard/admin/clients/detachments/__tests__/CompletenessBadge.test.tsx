import { describe, it, expect, vi, afterEach, beforeAll } from 'vitest'
import { render, screen, cleanup, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => <a href={href} {...rest}>{children}</a>,
}))

import CompletenessBadge from '../CompletenessBadge'
import { DETACHMENT_FOCUS_FIELD_EVENT } from '@/lib/detachments/focus-field'
import type { MissingFieldItem } from '@/lib/detachments/remediation-targets'

const MISSING: MissingFieldItem[] = [
  { key: 'contact_number', label: 'Contact number', kind: 'form', tab: 'basic', field: 'contact_number' },
  { key: 'idof', label: 'Authorized headcount (IDOF)', kind: 'link', href: '/dashboard/admin/clients/detachments/det-1/idofs/new' },
]

// Radix popovers need these in jsdom (same as DetachmentRowActions.confirm.test.tsx).
beforeAll(() => {
  if (!Element.prototype.hasPointerCapture) (Element.prototype as unknown as { hasPointerCapture: () => boolean }).hasPointerCapture = () => false
  if (!Element.prototype.scrollIntoView) (Element.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {}
})
afterEach(cleanup)

describe('CompletenessBadge', () => {
  it('stays a plain, non-interactive badge when no missing list is passed (list pages)', () => {
    render(<CompletenessBadge score={0.5} />)
    expect(screen.getByText('50% complete')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('shows "Complete" for a full score even when a list is passed', () => {
    render(<CompletenessBadge score={1} missing={[]} />)
    expect(screen.getByText(/Complete/)).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('becomes a button that lists the missing fields', async () => {
    const user = userEvent.setup()
    render(<CompletenessBadge score={0.5} missing={MISSING} />)
    await user.click(screen.getByRole('button', { name: /50% complete/ }))
    expect(await screen.findByText('Missing fields (2)')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Contact number' })).toBeTruthy()
    expect(screen.getByRole('link', { name: /Authorized headcount/ }).getAttribute('href'))
      .toBe('/dashboard/admin/clients/detachments/det-1/idofs/new')
  })

  it('a form field asks the page to jump to its tab and focus it, then closes the list', async () => {
    const user = userEvent.setup()
    const seen: unknown[] = []
    const h = (e: Event) => { e.preventDefault(); seen.push((e as CustomEvent).detail) }
    window.addEventListener(DETACHMENT_FOCUS_FIELD_EVENT, h)
    render(<CompletenessBadge score={0.5} missing={MISSING} />)
    await user.click(screen.getByRole('button', { name: /50% complete/ }))
    await user.click(await screen.findByRole('button', { name: 'Contact number' }))
    await waitFor(() => expect(seen).toEqual([{ tab: 'basic', field: 'contact_number' }]))
    await waitFor(() => expect(screen.queryByText('Missing fields (2)')).toBeNull())
    window.removeEventListener(DETACHMENT_FOCUS_FIELD_EVENT, h)
  })
})
