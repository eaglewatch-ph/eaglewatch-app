import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import GroupsStrip, { GroupsUnavailableNotice } from '../GroupsStrip'
import { ManpowerCollapseProvider } from '@/components/reports/ManpowerCollapse'

const summary = {
  groups: 3, unnamed: 2, hiddenGroups: 1, vacantRelievers: 2,
  chips: [
    { storeGroup: 1, label: 'Group 1 · Iloilo', saKey: 'e1', saLabel: 'Ana', named: true, vacant: true, hidden: false },
    { storeGroup: 2, label: 'Group 2', saKey: 'e1', saLabel: 'Ana', named: false, vacant: false, hidden: true },
    { storeGroup: 3, label: 'Group 3', saKey: 'e2', saLabel: 'Ben', named: false, vacant: false, hidden: false },
  ],
}

// The chips are jump links that read the Manpower collapse context, so the strip renders inside its provider.
const renderStrip = (ui: React.ReactElement) => render(<ManpowerCollapseProvider allSaKeys={['e1', 'e2']}>{ui}</ManpowerCollapseProvider>)

describe('GroupsStrip', () => {
  it('summarises and links every group to its header anchor', () => {
    renderStrip(<GroupsStrip summary={summary} anchorSuffix="" />)
    expect(screen.getByText(/3 groups/).textContent).toMatch(/3 groups · 2 unnamed · 2 vacant relievers · 1 with no branches today/)
    expect(screen.getByRole('link', { name: /Group 1 · Iloilo/ }).getAttribute('href')).toBe('#group-1')
    expect(screen.getByRole('link', { name: /Group 3/ }).getAttribute('href')).toBe('#group-3')
  })
  it('mobile anchors use the -m suffix; vacant + hidden are announced', () => {
    renderStrip(<GroupsStrip summary={summary} anchorSuffix="-m" />)
    const g1 = screen.getByRole('link', { name: /Group 1 · Iloilo/ })
    expect(g1.getAttribute('href')).toBe('#group-1-m')
    expect(g1.getAttribute('aria-label')).toBe('Group 1 · Iloilo — Ana — reliever vacant')
    expect(screen.getByRole('link', { name: /Group 2/ }).getAttribute('aria-label')).toBe('Group 2 — Ana — no branches need guards today')
  })
  it('renders nothing when there are no groups', () => {
    const { container } = renderStrip(<GroupsStrip summary={{ ...summary, groups: 0, chips: [] }} anchorSuffix="" />)
    expect(container.textContent).toBe('')
  })
  it('singularises one group / one vacant reliever and omits the hidden clause at zero', () => {
    const one = { groups: 1, unnamed: 0, hiddenGroups: 0, vacantRelievers: 1, chips: [summary.chips[0]] }
    renderStrip(<GroupsStrip summary={one} anchorSuffix="" />)
    expect(screen.getByText(/1 group/).textContent).toBe('1 group · 0 unnamed · 1 vacant reliever')
  })
})

describe('GroupsUnavailableNotice', () => {
  it('says the groups are unavailable and the branches are shown ungrouped, read-only', () => {
    render(<GroupsUnavailableNotice />)
    expect(screen.getByRole('status').textContent).toBe('Group data is unavailable right now — showing all branches in one list without groups, read-only.')
  })
})
