// components/movements/__tests__/MovementMobileCardList.test.tsx
//
// A status-only row's "Out for N days" count must depend
// only on the `today` prop — never on the device clock — or a server/phone
// clock mismatch fails hydration.

import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
// A status-only card now carries the row actions (the shared safe-refresh hook needs the router).
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))

// The Details region of a movement-backed row lazy-reads the typed columns.
vi.mock('@/lib/supabase/client', () => {
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'order', 'in']) q[m] = () => q
  q.maybeSingle = async () => ({ data: null })
  q.then = (cb: (r: { data: unknown[] }) => unknown) => cb({ data: [] })
  return { createClient: () => ({ from: () => q }) }
})

import MovementMobileCardList from '../MovementMobileCardList'
import type { Row } from '@/lib/movements/types'
import { RESIGNATION_SWEEP_NOTES_PREFIX } from '@/lib/movements/system-filed'
import { SYSTEM_ACTOR_ID } from '@/lib/system-actor'

afterEach(cleanup)

const statusOnlyRow: Row = {
  id: '',
  movement_type: 'on_leave',
  guard_id: 'g1',
  guard_name: 'Juan Dela Cruz',
  guard_code: 'EW-001',
  guard_position: 'Guard',
  detachment_id: 'd1',
  detachment_name: 'Main Gate',
  effective_date: '',
  expected_return: null,
  notes: null,
  reviewer_notes: null,
  review_status: 'acknowledged',
  created_at: '2026-09-20T00:00:00Z',
  supervisor_name: '',
  reviewed_at: null,
  reviewer_name: null,
  is_status_only: true,
  out_since: '2026-09-20',
}

describe('<MovementMobileCardList> "Out for N days"', () => {
  it('uses the passed `today`, not the device clock — two different todays, two different day counts', () => {
    const { unmount } = render(
      <MovementMobileCardList rows={[statusOnlyRow]} tab="out-guards" canEdit={false} isSuperAdmin={false} today="2026-09-22" />,
    )
    expect(screen.getByText(/Out for 2 days/)).toBeInTheDocument()
    unmount()

    render(
      <MovementMobileCardList rows={[statusOnlyRow]} tab="out-guards" canEdit={false} isSuperAdmin={false} today="2026-09-25" />,
    )
    expect(screen.getByText(/Out for 5 days/)).toBeInTheDocument()
  })

  it('renders the same day count whatever the device clock says, given a fixed `today`', () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-09-22T03:00:00Z'))
    const { unmount } = render(
      <MovementMobileCardList rows={[statusOnlyRow]} tab="out-guards" canEdit={false} isSuperAdmin={false} today="2026-09-22" />,
    )
    expect(screen.getByText(/Out for 2 days/)).toBeInTheDocument()
    unmount()

    vi.setSystemTime(Date.parse('2027-01-01T00:00:00Z'))
    render(
      <MovementMobileCardList rows={[statusOnlyRow]} tab="out-guards" canEdit={false} isSuperAdmin={false} today="2026-09-22" />,
    )
    expect(screen.getByText(/Out for 2 days/)).toBeInTheDocument()
    vi.useRealTimers()
  })
})

describe('<MovementMobileCardList> AWOL case link (inside Details)', () => {
  const awolRow: Row = { ...statusOnlyRow, open_awol_case: { href: '/dashboard/admin/awol/case-1', sequence: 7 } }

  it('links an admin to the open AWOL case from Details, and shows nothing to a non-admin', async () => {
    const u = userEvent.setup()
    const { unmount } = render(
      <MovementMobileCardList rows={[awolRow]} tab="out-guards" canEdit={false} isSuperAdmin={false} viewerIsAdmin today="2026-09-22" />,
    )
    expect(screen.queryByRole('link', { name: /AWOL case/ })).toBeNull() // not on the card face
    await u.click(screen.getByRole('button', { name: 'Details' }))
    expect(screen.getByRole('link', { name: /AWOL case/ })).toHaveAttribute('href', '/dashboard/admin/awol/case-1')
    unmount()

    render(
      <MovementMobileCardList rows={[awolRow]} tab="out-guards" canEdit={false} isSuperAdmin={false} viewerIsAdmin={false} today="2026-09-22" />,
    )
    await u.click(screen.getByRole('button', { name: 'Details' }))
    expect(screen.queryByRole('link', { name: /AWOL case/ })).toBeNull()
  })
})

describe('<MovementMobileCardList> trimmed card', () => {
  const noProfile = { guardProfileBase: '/dashboard/admin/human-resources/employees' }
  const card = (over: Partial<Row> = {}, tab: 'out-guards' | 'new-guards' | 'records' = 'out-guards', extra: Record<string, unknown> = {}) =>
    render(
      <MovementMobileCardList
        rows={[{ ...statusOnlyRow, guard_contact_number: '09000000002', ...over }]} tab={tab} canEdit isSuperAdmin={false}
        today="2026-09-22" {...noProfile} {...extra}
      />,
    )

  it('a status-only face shows name, code, two chips and the fact line only; Details brings back detachment and phone', async () => {
    // Catches: a bloated face (detachment / phone back on it) and the opposite, "details lost" (owner 11-29).
    const u = userEvent.setup()
    card()
    const art = screen.getByRole('article', { name: 'Juan Dela Cruz' })
    expect(within(art).getByText('EW-001')).toBeInTheDocument()
    expect(within(art).getByText('No record on file')).toBeInTheDocument()
    expect(within(art).getByText(/^Out for 2 days/)).toBeInTheDocument()
    expect(within(art).queryByText('Main Gate')).toBeNull()
    expect(within(art).queryByText('09000000002')).toBeNull()
    const details = within(art).getByRole('button', { name: 'Details' })
    await u.click(details)
    expect(details).toHaveAttribute('aria-expanded', 'true')
    expect(within(art).getByText('Main Gate')).toBeInTheDocument()
    expect(within(art).getByText('09000000002')).toBeInTheDocument()
  })

  it('links and the actions button never toggle the card; plain card text does', async () => {
    // Catches: a tap on the name or the menu opening Details by accident (design §8.10).
    const u = userEvent.setup()
    card({}, 'out-guards', { onQuickFile: vi.fn() }) // a menu to tap
    const art = screen.getByRole('article', { name: 'Juan Dela Cruz' })
    await u.click(within(art).getByRole('link', { name: 'Juan Dela Cruz' }))
    expect(within(art).getByRole('button', { name: 'Details' })).toHaveAttribute('aria-expanded', 'false')
    await u.click(within(art).getByRole('button', { name: /actions$/ }))
    await u.keyboard('{Escape}')
    expect(within(art).getByRole('button', { name: 'Details' })).toHaveAttribute('aria-expanded', 'false')
    // a portaled menu item (a div, not a button) must not toggle the card either
    await u.click(within(art).getByRole('button', { name: /actions$/ }))
    await u.click(await screen.findByRole('menuitem', { name: 'File a guard request' }))
    expect(within(art).getByRole('button', { name: 'Details' })).toHaveAttribute('aria-expanded', 'false')
    await u.click(within(art).getByText(/^Out for 2 days/))
    expect(within(art).getByRole('button', { name: 'Details' })).toHaveAttribute('aria-expanded', 'true')
  })

  it('an editor on Out Guards still sees the waiting-report link on a flagged record, beside Mark returned', () => {
    // Catches: the editor's "Mark returned" main button hiding the link to a newer report waiting for review (mobile cards only).
    const rec = { id: 'm1', is_status_only: false, movement_type: 'assignment_order', review_status: 'acknowledged', effective_date: '2026-09-10', expected_return: '2026-09-14', out_since: null, pending_report: { id: 'r1', review_status: 'pending', movement_type: 'on_sick_leave' } } as Partial<Row>
    card(rec, 'out-guards', { onChipClick: vi.fn() })
    const art = screen.getByRole('article', { name: 'Juan Dela Cruz' })
    expect(within(art).getByRole('link', { name: 'Report waiting for review' })).toHaveAttribute('href', '/dashboard/admin/deployment/guard-movement/r1')
    expect(within(art).getByRole('button', { name: 'Mark returned' })).toBeInTheDocument()
  })

  it('the select checkbox appears only in select mode, and only on bulk-selectable rows', () => {
    // Catches: a checkbox on every phone card all the time (clutter) or on a row bulk actions cannot act on.
    const toggle = vi.fn()
    const { unmount } = card({}, 'out-guards', { onToggleSelect: toggle })
    expect(screen.queryByRole('checkbox')).toBeNull()
    unmount()
    const { unmount: u2 } = card({}, 'out-guards', { onToggleSelect: toggle, selectMode: true })
    expect(screen.getByRole('checkbox', { name: 'Select Juan Dela Cruz' })).toBeInTheDocument()
    u2()
    card({ pending_report: { id: 'r1', review_status: 'pending', movement_type: 'on_sick_leave' } }, 'out-guards', { onToggleSelect: toggle, selectMode: true })
    expect(screen.queryByRole('checkbox')).toBeNull()
  })

  it('Records: fact line is the date range with its day count, the status pill is a chip, and the portal gets no Print', async () => {
    // Catches: Records cards losing their date range, or the portal viewer being offered the admin print route.
    const u = userEvent.setup()
    const rec = { id: 'm9', is_status_only: false, movement_type: 'assignment_order', review_status: 'acknowledged', effective_date: '2026-09-10', expected_return: '2026-09-14', out_since: null } as Partial<Row>
    const { unmount } = card(rec, 'records', { viewerIsAdmin: false, canEdit: false })
    expect(screen.getByText('Sep 10-14, 2026 (5 days)')).toBeInTheDocument()
    expect(screen.getByText('Acknowledged')).toBeInTheDocument()
    await u.click(screen.getByRole('button', { name: 'Details' }))
    expect(screen.queryByRole('link', { name: /Print/ })).toBeNull()
    unmount()
  })
})

describe('<MovementMobileCardList> auto-filed Resignation actions', () => {
  // Catches: the card menu offering Flag / Withdraw / Delete (or any button at all to a viewer who cannot act) on a Resignation the nightly
  // run filed, which the database row guard refuses.
  const autoFiled: Row = {
    ...statusOnlyRow, id: 'm-res', is_status_only: false, movement_type: 'resigned', review_status: 'pending', out_since: null,
    submitted_by: SYSTEM_ACTOR_ID, notes: `${RESIGNATION_SWEEP_NOTES_PREFIX} (2026-11-30)`,
  } as Row
  const open = async (extra: Record<string, unknown>) => {
    const u = userEvent.setup()
    render(<MovementMobileCardList rows={[autoFiled]} tab="records" canEdit isSuperAdmin today="2026-12-01" {...extra} />)
    await u.click(screen.getByRole('button', { name: /actions$/ }))
    return screen.queryAllByRole('menuitem').map((i) => i.textContent ?? '')
  }

  it('an allowed viewer keeps Edit and the read items, and no Change status / Flag / Withdraw / Delete', async () => {
    const items = await open({ canActOnAutoFiledResignation: true })
    expect(items).toEqual(['Edit record', 'Copy details'])
  })

  it('a viewer who cannot act (the flag absent) gets no write item, not even Edit', async () => {
    const items = await open({})
    expect(items).toEqual(['Copy details'])
  })
})
