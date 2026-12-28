/**
 * A viewed account can be sent to a sign-in-group page (the accessibility report, profile setup, the waiting page), which has
 * no dashboard around it: without the bar there is no way back to the super admin.
 */
import { renderToReadableStream } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/impersonation/active', () => ({
  getActiveImpersonationCached: vi.fn(async () => ({ targetName: 'Demo Guard' })),
}))
vi.mock('@/app/dashboard/admin/settings/impersonation-actions', () => ({ stopImpersonation: vi.fn() }))

import AuthLayout from '../layout'

describe('sign-in group layout', () => {
  it('shows who is being viewed and the Stop button above the page', async () => {
    const stream = await renderToReadableStream(<AuthLayout><p>Report form</p></AuthLayout>)
    await stream.allReady
    const host = document.createElement('div')
    host.innerHTML = await new Response(stream).text()

    expect(host.textContent).toContain('Report form')
    expect(host.textContent).toContain('Viewing as Demo Guard')
    expect(host.querySelector('form button[type="submit"]')?.textContent).toContain('Stop')
  })
})
