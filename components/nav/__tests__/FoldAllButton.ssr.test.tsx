import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup } from '@testing-library/react'
import { hydrateRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'

let pathname = '/dashboard/admin/clients'
vi.mock('next/navigation', () => ({ usePathname: () => pathname }))
vi.mock('@/lib/settings/nav-open-groups-actions', () => ({
  saveNavOpenGroups: async () => ({ ok: true as const }),
  resetNavOpenGroups: async () => ({ ok: true as const }),
}))

import NavGroupMemory from '../NavGroupMemory'
import NavGroup from '../NavGroup'
import FoldAllButton from '../FoldAllButton'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

const GROUPS = [
  { label: 'Clients', paths: ['/dashboard/admin/clients'] },
  { label: 'Security Assistant', paths: ['/dashboard/reports/securityassistant'] },
]
const header = (saved: string[]) => (
  <NavGroupMemory initial={saved} persist ownerId="u1" visibleGroups={GROUPS}>
    <FoldAllButton />
    <NavGroup label="Clients" paths={['/dashboard/admin/clients']}><a href="/c">Companies</a></NavGroup>
    <NavGroup label="Security Assistant" paths={['/dashboard/reports/securityassistant']}><a href="/p">Payroll</a></NavGroup>
  </NavGroupMemory>
)
const label = (root: ParentNode) => root.querySelector('button[aria-label$="all sidebar groups"]')?.getAttribute('aria-label')

// NavGroup's isAnyActive and NavGroupMemory's under() are two copies of one formula; if they drift, the server's
// fold-button face and the first client commit disagree.
describe('fold button face: server render vs the client after effects', () => {
  it('saved = a group that is not the current page\'s group → "Collapse all" on the server and after mount', async () => {
    pathname = '/dashboard/admin/clients/companies'
    const html = renderToString(header(['Security Assistant']))
    const host = document.createElement('div')
    host.innerHTML = html
    document.body.appendChild(host)
    expect(label(host)).toBe('Collapse all sidebar groups')

    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    let root!: ReturnType<typeof hydrateRoot>
    await act(async () => { root = hydrateRoot(host, header(['Security Assistant'])) })
    await act(async () => {})
    expect(label(host)).toBe('Collapse all sidebar groups')
    expect(errors).not.toHaveBeenCalled()   // no hydration mismatch
    await act(async () => { root.unmount() })
    host.remove()
  })
})
