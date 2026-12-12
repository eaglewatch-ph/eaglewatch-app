import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

// #1452: a context value that changes while the page hydrates makes React client-render every still-dehydrated
// Suspense boundary below it (a duplicate of the streamed page). NavGroupMemory sits above the page, and its
// groups report their open state from effects during hydration, so NONE of the contexts it creates may change
// identity because of that. Collect every context created while the modules load and watch them all.
const created = vi.hoisted(() => [] as import('react').Context<unknown>[])
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    createContext: ((...args: Parameters<typeof actual.createContext>) => {
      const c = actual.createContext(...args)
      created.push(c as import('react').Context<unknown>)
      return c
    }) as typeof actual.createContext,
  }
})
vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard' }))
vi.mock('@/lib/settings/nav-open-groups-actions', () => ({
  saveNavOpenGroups: async () => ({ ok: true as const }),
  resetNavOpenGroups: async () => ({ ok: true as const }),
}))

import { use } from 'react'
import NavGroupMemory, { useNavGroupState } from '../NavGroupMemory'
import NavGroup from '../NavGroup'

afterEach(cleanup)

const GROUPS = [
  { label: 'Clients', paths: ['/dashboard/admin/clients'] },
  { label: 'Security Assistant', paths: ['/dashboard/reports/securityassistant'] },
]

let spyRenders = 0
// A plain child that consumes every context in play: it re-renders only if one of their values changes.
function ContextSpy() {
  spyRenders += 1
  for (const c of created) use(c) // use() may sit in a loop; useContext may not
  return null
}
function Reader() {
  return <output data-testid="state">{JSON.stringify(useNavGroupState())}</output>
}
const state = () => JSON.parse(screen.getByTestId('state').textContent!)

function tree() {
  return (
    <NavGroupMemory initial={['Clients']} persist ownerId="u1" visibleGroups={GROUPS}>
      <ContextSpy />
      <Reader />
      <NavGroup label="Clients" paths={['/dashboard/admin/clients']}><a href="/c">Companies</a></NavGroup>
      <NavGroup label="Security Assistant" paths={['/dashboard/reports/securityassistant']}><a href="/p">Payroll</a></NavGroup>
    </NavGroupMemory>
  )
}

describe('NavGroupMemory contexts stay stable while groups report', () => {
  it('no context value changes when the groups report on mount or toggle, yet useNavGroupState readers update', () => {
    spyRenders = 0
    render(tree())
    expect(created.length).toBeGreaterThan(0)
    // Mount: both groups called report() from an effect.
    expect(spyRenders).toBe(1)
    expect(state()).toMatchObject({ canCollapse: true, canExpand: true, savedLabels: ['Clients'] })

    // Toggle (record + report): the reader sees the new state, the plain consumer is untouched.
    fireEvent.click(screen.getByRole('button', { name: 'Clients' }))
    expect(state()).toMatchObject({ canCollapse: false, canExpand: true, savedLabels: [] })
    expect(spyRenders).toBe(1)
  })
})
