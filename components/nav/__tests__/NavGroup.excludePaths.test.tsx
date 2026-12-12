import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

// R1-B1: a page moved to another group must not light / auto-open its old group.
let pathname = '/dashboard'
vi.mock('next/navigation', () => ({ usePathname: () => pathname }))
const save = vi.fn(async (_g: string[]) => ({ ok: true as const }))
vi.mock('@/lib/settings/nav-open-groups-actions', () => ({
  saveNavOpenGroups: (_o: string, g: string[]) => save(g),
  resetNavOpenGroups: async () => ({ ok: true as const }),
}))

import NavGroupMemory, { NAV_GROUPS_SAVE_DELAY_MS, useNavGroupMemory } from '../NavGroupMemory'
import NavGroup from '../NavGroup'

afterEach(() => { cleanup(); vi.useRealTimers(); save.mockClear() })

const STATS = '/dashboard/admin/deployment/statistics/discipline'
const GROUPS = [
  { label: 'Deployment', paths: ['/dashboard/admin/deployment/statistics'], excludePaths: [STATS] },
  { label: 'Discipline', paths: [STATS] },
]
function Probe() {
  return <button onClick={useNavGroupMemory().collapseAll}>collapse</button>
}
function tree(initial: string[] | null = null) {
  return (
    <NavGroupMemory initial={initial} persist={true} ownerId="u1" visibleGroups={GROUPS}>
      <Probe />
      <NavGroup label="Deployment" paths={GROUPS[0].paths} excludePaths={GROUPS[0].excludePaths}><a href="/d">Stats</a></NavGroup>
      <NavGroup label="Discipline" paths={GROUPS[1].paths}><a href="/x">Discipline Statistics</a></NavGroup>
    </NavGroupMemory>
  )
}
const header = (name: string) => screen.getByRole('button', { name })

describe('NavGroup excludePaths', () => {
  it('on the moved page only the new group is lit and open', () => {
    pathname = STATS
    render(tree())
    expect(header('Deployment').hasAttribute('data-nav-active')).toBe(false)
    expect(header('Deployment').getAttribute('aria-expanded')).toBe('false')
    expect(header('Discipline').hasAttribute('data-nav-active')).toBe(true)
    expect(header('Discipline').getAttribute('aria-expanded')).toBe('true')
  })

  it('on a sibling page the old group still lights and opens', () => {
    pathname = '/dashboard/admin/deployment/statistics/kpis'
    render(tree())
    expect(header('Deployment').hasAttribute('data-nav-active')).toBe(true)
    expect(header('Deployment').getAttribute('aria-expanded')).toBe('true')
    expect(header('Discipline').hasAttribute('data-nav-active')).toBe(false)
  })

  it("Collapse all keeps only the new group open (the memory's active set)", async () => {
    vi.useFakeTimers()
    pathname = STATS
    render(tree(['Deployment', 'Discipline']))
    expect(header('Deployment').getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(screen.getByText('collapse'))
    await act(async () => { await vi.advanceTimersByTimeAsync(NAV_GROUPS_SAVE_DELAY_MS + 50) })
    expect(header('Deployment').getAttribute('aria-expanded')).toBe('false')
    expect(header('Discipline').getAttribute('aria-expanded')).toBe('true')
    expect(save).toHaveBeenLastCalledWith(['Discipline'])
  })
})
