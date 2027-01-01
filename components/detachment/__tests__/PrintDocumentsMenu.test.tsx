import { describe, it, expect, afterEach, beforeAll, vi } from 'vitest'
import { render, screen, cleanup, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import PrintDocumentsMenu from '../PrintDocumentsMenu'

beforeAll(() => {
  // Radix DropdownMenu in jsdom (same polyfills as DetachmentRowActions.confirm.test.tsx).
  if (!Element.prototype.hasPointerCapture) (Element.prototype as unknown as { hasPointerCapture: () => boolean }).hasPointerCapture = () => false
  if (!Element.prototype.scrollIntoView) (Element.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {}
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('PrintDocumentsMenu', () => {
  it('is a menu button that opens the print links, each in a new tab', async () => {
    const user = userEvent.setup()
    render(<PrintDocumentsMenu detachmentId="d1" siblingIds={['d2']} dcName="Acme DC" materialsView />)
    const trigger = screen.getByRole('button', { name: /print & documents/i })
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    await user.click(trigger)
    const po = await screen.findByRole('menuitem', { name: /^promotion order$/i })
    expect(po.getAttribute('href')).toBe('/dashboard/admin/materials/promotion-order/site/d1')
    expect(po.getAttribute('target')).toBe('_blank')
    expect(po.getAttribute('rel')).toBe('noreferrer')
    expect(screen.getByRole('menuitem', { name: /201 chase list/i }).getAttribute('href'))
      .toBe('/dashboard/admin/deployment/expiring-files/detachment/d1/pdf')
    expect(screen.getByRole('menuitem', { name: 'Promotion Order for 2 sites' }).getAttribute('href'))
      .toBe('/dashboard/admin/materials/promotion-order/make?sites=d1,d2')
  })

  it('omits the cluster item when the site has no siblings', async () => {
    const user = userEvent.setup()
    render(<PrintDocumentsMenu detachmentId="d1" siblingIds={[]} dcName={null} materialsView />)
    await user.click(screen.getByRole('button', { name: /print & documents/i }))
    await screen.findByRole('menuitem', { name: /^promotion order$/i })
    expect(screen.queryByRole('menuitem', { name: /sites/i })).toBeNull()
  })

  it('opens from the keyboard and closes on Escape', async () => {
    const user = userEvent.setup()
    render(<PrintDocumentsMenu detachmentId="d1" siblingIds={[]} dcName={null} materialsView />)
    await user.tab()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /print & documents/i }))
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('menu')).toBeTruthy()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
  })
})
