// @vitest-environment jsdom
// Issue #3129: the Address flags footer offered 5/10/25/50/100 although the server always cuts 25 rows, so picking 50
// with 26 rows still showed 25 and the select snapped back. The page size the server really uses is the only choice.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, cleanup, screen, fireEvent } from '@testing-library/react'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/admin/deployment/accessibility',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => vi.fn(), noteServerReached: vi.fn(() => false) }))
vi.mock('@/app/dashboard/admin/address-flags/actions', () => ({
  hrDecideAddress: vi.fn(), loadAddressHistory: vi.fn(async () => ({ events: [] })), ruleAddressCase: vi.fn(),
}))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('@/components/ui/BackToTop', () => ({ BackToTop: () => null }))
vi.mock('@/components/admin/queue-page/FilterBar', () => ({ default: () => null }))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({
  useDisplayPrefs: () => ({ tableDensity: 'comfortable' }),
}))

import AddressFlagsPanel from '@/components/accessibility/address-flags/AddressFlagsPanel'
import type { HrAddressRow } from '@/lib/accessibility/address-check/types'

const noAddress = { street: null, barangay: null, city: null }
function row(i: number): HrAddressRow {
  return {
    id: `chk-${i}`, employeeId: `emp-${i}`, guardCode: `G${i}`, guardName: `Guard ${i}`, detachmentName: 'Site A',
    submittedAt: '2026-12-01T00:00:00Z', checkStatus: 'flagged', version: 1, isOverdue: false,
    caseId: `case-${i}`, openedAt: '2026-12-02T00:00:00Z', why: null, flagReason: 'wrong_address', howChecked: 'hr',
    flagNote: null, flaggedByName: 'Sam Supervisor', restoreOutcome: null, restoreNeverChecked: false,
    before: noAddress, sent: noAddress, current: noAddress, restore: noAddress, sharedCount: 0,
    detachmentAddress: { line1: null, line2: null, city: null }, clearance: null,
  }
}

afterEach(cleanup)

describe('AddressFlagsPanel footer', () => {
  it('26 rows at the fixed 25 per page: shows "Showing 1–25 of 26" and no per-page select', { timeout: 30_000 }, () => {
    window.matchMedia = ((q: string) => ({
      matches: false, media: q, onchange: null,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia
    const rows = Array.from({ length: 25 }, (_, i) => row(i + 1))
    const { container } = render(
      <AddressFlagsPanel
        view="cases" rows={rows} total={26} page={1} perPage={25}
        prevHref={null} nextHref="?page=2" casesHref="?" needsHrHref="?view=needs-hr" oldSiteHref="?view=old-site" oldSiteRows={[]} oldSiteCount={0} canEditOldSite={false}
        casesCount={26} needsHrCount={0} loadFailed={false} cityOptions={[]} cityDegraded={false}
      />,
    )
    expect(container.textContent).toContain('Showing 1–25 of 26')
    expect(screen.queryByText('Per page')).toBeNull()
    expect(screen.queryByRole('combobox', { name: /per page/i })).toBeNull()
  })

  // Catches: the Review button wired to nothing once the list left the queue shell (a flagged address nobody can rule on), or Close leaving the dialog open.
  it('Review opens the ruling dialog for that guard; Close closes only it', () => {
    window.matchMedia = ((q: string) => ({
      matches: false, media: q, onchange: null,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia
    render(
      <AddressFlagsPanel
        view="cases" rows={[row(1), row(2)]} total={2} page={1} perPage={25}
        prevHref={null} nextHref={null} casesHref="?" needsHrHref="?view=needs-hr" oldSiteHref="?view=old-site" oldSiteRows={[]} oldSiteCount={0} canEditOldSite={false}
        casesCount={2} needsHrCount={0} loadFailed={false} cityOptions={[]} cityDegraded={false}
      />,
    )
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getAllByRole('button', { name: 'Review address of Guard 2' })[0])
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByRole('dialog').textContent).toContain('Guard 2')
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  // Catches: a failed read showing the failure alert AND "No rows match the current filters." under it, telling HR the queue was checked and found empty.
  it('a failed read shows the alert and no table, empty text or pager', () => {
    window.matchMedia = ((q: string) => ({
      matches: false, media: q, onchange: null,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia
    const { container } = render(
      <AddressFlagsPanel
        view="cases" rows={[]} total={0} page={1} perPage={25}
        prevHref={null} nextHref={null} casesHref="?" needsHrHref="?view=needs-hr" oldSiteHref="?view=old-site" oldSiteRows={[]} oldSiteCount={0} canEditOldSite={false}
        casesCount={null} needsHrCount={null} loadFailed cityOptions={[]} cityDegraded={false}
      />,
    )
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(container.textContent).not.toMatch(/No rows match|No supervisor flag is waiting|Showing/)
  })
})

describe('AddressFlagsPanel old site differences view', () => {
  const base = { guardName: 'Guard 1', guardCode: 'G1', detachmentName: 'Site A', source: 'other' as const, sourceAt: null, exportDay: '2026-12-01', willKeep: false }
  const oldSiteRows = [
    { ...base, key: 'emp-1:contact', employeeId: 'emp-1', field: 'contact' as const, appValue: '09000000001', oldSiteValue: '09000000002' },
    { ...base, key: 'emp-1:address', employeeId: 'emp-1', field: 'address' as const, appValue: '5 Old Road, Testville', oldSiteValue: '1 Test Street, Testville', willKeep: true },
  ]
  const mm = () => {
    window.matchMedia = ((q: string) => ({
      matches: false, media: q, onchange: null,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia
  }
  const panel = (canEdit: boolean) => (
    <AddressFlagsPanel
      view="old-site" rows={[]} total={2} page={1} perPage={25}
      prevHref={null} nextHref={null} casesHref="?" needsHrHref="?view=needs-hr" oldSiteHref="?view=old-site" oldSiteRows={oldSiteRows} oldSiteCount={2} canEditOldSite={canEdit}
      casesCount={0} needsHrCount={0} loadFailed={false} cityOptions={[]} cityDegraded={false} canViewEmployees
    />
  )
  const openMenu = (who: string) => fireEvent.keyDown(screen.getAllByRole('button', { name: `Action ··· for ${who}` })[0], { key: 'Enter' })

  // Catches: the heavy per-row "Use old site's ..." button coming back, or an address row offering a write that does not exist (the app's address is the newer one).
  it('puts "Use old site\'s value" in the row menu of a contact row only, and never as a row button', () => {
    mm()
    render(panel(true))
    expect(screen.queryByRole('button', { name: /Use the old site's number/ })).toBeNull()
    openMenu('Guard 1, contact number')
    expect(screen.getByRole('menuitem', { name: "Use old site's value" })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: 'Open profile' })).toBeTruthy()
    cleanup()
    mm()
    render(panel(true))
    openMenu('Guard 1, address')
    expect(screen.queryByRole('menuitem', { name: "Use old site's value" })).toBeNull()
    expect(screen.getByRole('menuitem', { name: 'Open profile' })).toBeTruthy()
  })

  // Catches: a read-only HR viewer being offered the write (the action and the database refuse it, but the menu must not invite it).
  it('a viewer without the HR edit right gets no "Use old site\'s value"', () => {
    mm()
    render(panel(false))
    openMenu('Guard 1, contact number')
    expect(screen.queryByRole('menuitem', { name: "Use old site's value" })).toBeNull()
    expect(screen.getByRole('menuitem', { name: 'Open profile' })).toBeTruthy()
  })
})
