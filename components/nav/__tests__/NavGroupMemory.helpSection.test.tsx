import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard' }))
vi.mock('@/lib/settings/nav-open-groups-actions', () => ({
  saveNavOpenGroups: async () => ({ ok: true as const }),
  resetNavOpenGroups: async () => ({ ok: true as const }),
}))

import NavGroupMemory from '../NavGroupMemory'
import { ShortcutsProvider } from '@/components/shortcuts/ShortcutsContext'

afterEach(cleanup)

const GROUPS = [
  { label: 'Clients', paths: ['/dashboard/admin/clients'] },
  { label: 'Security Assistant', paths: ['/dashboard/reports/securityassistant'] },
]

function mount(groups: typeof GROUPS) {
  render(
    <ShortcutsProvider>
      <NavGroupMemory initial={null} persist ownerId="u1" visibleGroups={groups}><span /></NavGroupMemory>
    </ShortcutsProvider>,
  )
  fireEvent.keyDown(window, { key: '?' }) // opens the shortcuts help screen
}

describe('NavGroupMemory shortcuts-help section', () => {
  it('lists a "Sidebar" section with the fold shortcut when there are 2+ groups', () => {
    mount(GROUPS)
    expect(screen.getByRole('heading', { name: 'Sidebar' })).toBeTruthy()
    expect(screen.getByText(/Collapse or expand all sidebar groups/)).toBeTruthy()
  })
  it('lists nothing with a single group', () => {
    mount(GROUPS.slice(0, 1))
    expect(screen.getByRole('heading', { name: 'Keyboard shortcuts' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Sidebar' })).toBeNull()
  })
})
