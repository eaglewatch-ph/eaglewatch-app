// @vitest-environment jsdom
// Drill page for the "SA incomplete duties" card: the real page, with the gate, the builder and the list component
// stubbed (the builder is covered in the rule's own tests; the list in AnomalyListPage's).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, within } from '@testing-library/react'
import type { ReactNode } from 'react'

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => <a href={href} {...rest}>{children}</a>,
}))
vi.mock('next/navigation', () => ({
  redirect: (u: string) => { throw new Error(`NEXT_REDIRECT:${u}`) },
}))
const supabase = { tag: 'supabase' }
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => supabase) }))
vi.mock('@/lib/datetime/request-now', () => ({
  getRequestNow: () => Date.parse('2026-08-20T04:00:00Z'),
  getRequestTodayPHT: () => '2026-08-20',
}))
const gate = vi.hoisted(() => vi.fn())
vi.mock('@/lib/sa-payroll/admin-page-gate', () => ({ gateSaPayrollAdminPage: gate }))
const build = vi.hoisted(() => vi.fn())
vi.mock('@/lib/dashboard/anomalies/rules/sa-incomplete-duties', () => ({
  buildSaIncompleteDuties: build,
  SA_INCOMPLETE_DRILL_TIMEOUT_MS: 25_000,
}))
const listProps = vi.hoisted(() => vi.fn())
vi.mock('@/components/dashboard/anomalies/AnomalyListPage', () => ({
  AnomalyListPage: (p: { title: string; subtitle?: string; items: { name: string }[]; banner?: ReactNode }) => {
    listProps(p)
    return (
      <div data-testid="list">
        <h1>{p.title}</h1>
        <p>{p.subtitle}</p>
        <div data-testid="banner">{p.banner}</div>
        <ul>{p.items.map((i) => <li key={i.name}>{i.name}</li>)}</ul>
      </div>
    )
  },
}))

import Page from '@/app/dashboard/admin/anomalies/sa-incomplete-duties/page'
import { SA_INCOMPLETE_DRILL_TIMEOUT_MS } from '@/lib/dashboard/anomalies/rules/sa-incomplete-duties'
import { OPEN_DUTIES_PATH } from '@/lib/sa-payroll/anomaly-paths'

const LABEL = 'SA incomplete duties'
const dutyItem = { name: 'Ana Cruz', subText: '2 open sound-offs', severity: 'danger', href: `${OPEN_DUTIES_PATH}?sa=sa-1` }
const driftItem = { name: 'Ben Rodel', subText: 'c13 changed after approval', severity: 'danger', href: '/dashboard/reports/admin/sa-payroll/dmc-9' }
const detail = (over: Record<string, unknown> = {}, result: Record<string, unknown> = {}) => ({
  result: {
    key: 'sa-incomplete-duties', label: LABEL, classification: 'manhour', count: 3, severity: 'danger',
    items: [dutyItem, driftItem], subtitle: '1 SA with 2 open sound-offs; 1 approved payroll changed after approval',
    drillHref: '/dashboard/admin/anomalies/sa-incomplete-duties', ...result,
  },
  systemicDriftCount: null, legacyCount: 0, dayUnverifiable: [], ...over,
})
const show = async (sp: Record<string, string> = {}) => render(await Page({ searchParams: Promise.resolve(sp) }))

beforeEach(() => {
  gate.mockResolvedValue({ userId: 'admin-1', isAdmin: true })
  build.mockResolvedValue(detail())
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('SA incomplete duties drill page', () => {
  it('shows "Not authorised." and never builds when the gate says no', async () => {
    gate.mockResolvedValue(null)
    await show()
    expect(screen.getByText('Not authorised.')).toBeTruthy()
    expect(build).not.toHaveBeenCalled()
    expect(screen.queryByTestId('list')).toBeNull()
  })

  it('hands the duty and drift items to the list, with the rule label, subtitle and a dated CSV name', async () => {
    await show()
    const p = listProps.mock.calls[0][0]
    expect(p.items).toEqual([dutyItem, driftItem])
    expect(p.title).toBe(LABEL)
    expect(p.subtitle).toBe('1 SA with 2 open sound-offs; 1 approved payroll changed after approval')
    expect(p.filename).toMatch(/^sa-incomplete-duties-.*\.csv$/)
    expect(p.filename).toBe('sa-incomplete-duties-2026-08-20.csv')
    expect(screen.getByText('Ana Cruz')).toBeTruthy()
    expect(screen.getByText('Ben Rodel')).toBeTruthy()
    const link = within(screen.getByTestId('banner')).getByRole('link', { name: /all open duties/i })
    expect(link.getAttribute('href')).toBe(OPEN_DUTIES_PATH)
  })

  it('falls back to "<n> flagged" when the result has no subtitle', async () => {
    build.mockResolvedValue(detail({}, { subtitle: undefined }))
    await show()
    expect(listProps.mock.calls[0][0].subtitle).toBe('3 flagged')
  })

  it('calls the builder with the request clock, the expanded + fresh drift and the drill timeout', async () => {
    await show()
    expect(build).toHaveBeenCalledTimes(1)
    expect(build).toHaveBeenCalledWith(
      { supabase, today: '2026-08-20', nowMs: Date.parse('2026-08-20T04:00:00Z') },
      { expandDrift: true, fresh: true, timeoutMs: SA_INCOMPLETE_DRILL_TIMEOUT_MS },
    )
  })

  it('tells the admin about a systemic drift and to review the payroll settings first', async () => {
    build.mockResolvedValue(detail({ systemicDriftCount: 12 }))
    await show()
    const banner = screen.getByTestId('banner')
    expect(banner.textContent).toContain('12 approved DMCs changed after approval — likely a settings change or a data correction')
    expect(banner.textContent).toMatch(/payroll settings before sending anything back/)
  })

  it('shows no systemic line when the drift is not systemic', async () => {
    await show()
    expect(screen.getByTestId('banner').textContent).not.toMatch(/likely a settings change/)
  })

  it('shows an alert and NO list when the answer is unavailable', async () => {
    build.mockResolvedValue(detail({}, { unavailable: true, items: [], count: 0, severity: 'ok', subtitle: undefined }))
    await show()
    expect(screen.getByRole('alert').textContent).toMatch(/Couldn.t check .* right now — nothing here can be trusted/)
    expect(screen.queryByTestId('list')).toBeNull()
    expect(listProps).not.toHaveBeenCalled()
  })

  it('notes approved payrolls that cannot be re-checked (plural and singular)', async () => {
    build.mockResolvedValue(detail({ legacyCount: 2 }))
    await show()
    expect(screen.getByTestId('banner').textContent).toContain('2 approved payrolls were approved before change-checking')
    cleanup()
    build.mockResolvedValue(detail({ legacyCount: 1 }))
    await show()
    expect(screen.getByTestId('banner').textContent).toContain('1 approved payroll was approved before change-checking')
  })

  it('lists approved payrolls that could not be day-checked, grouped by reason, each linking to its DMC', async () => {
    build.mockResolvedValue(detail({ dayUnverifiable: [
      { dmcId: 'dmc-1', name: 'Claro', periodCode: '0926', reason: 'approver_removed' },
      { dmcId: 'dmc-2', name: 'Ben Rodel', periodCode: '1026', reason: 'no_approver_ticks' },
      { dmcId: 'dmc-3', name: 'Ana Cruz', periodCode: '1026', reason: 'no_approver_ticks' },
    ] }))
    await show()
    const banner = screen.getByTestId('banner')
    expect(banner.textContent).toContain("1 approved payroll couldn't be day-checked because the approver's account was removed")
    expect(banner.textContent).toContain("2 approved payrolls couldn't be day-checked because the approver's own day reviews are missing")
    const link = within(banner).getByRole('link', { name: /Ben Rodel/ })
    expect(link.getAttribute('href')).toBe('/dashboard/reports/admin/sa-payroll/dmc-2')
    expect(within(banner).getByRole('link', { name: /Claro/ }).getAttribute('href')).toBe('/dashboard/reports/admin/sa-payroll/dmc-1')
  })

  it('names only the reason that applies, and nothing when every approval could be day-checked', async () => {
    build.mockResolvedValue(detail({ dayUnverifiable: [{ dmcId: 'dmc-1', name: 'Claro', periodCode: '0926', reason: 'approver_removed' }] }))
    await show()
    expect(screen.getByTestId('banner').textContent).not.toMatch(/own day reviews are missing/)
    cleanup()
    build.mockResolvedValue(detail())
    await show()
    expect(screen.getByTestId('banner').textContent).not.toMatch(/day-checked/)
  })

  it('the settings advice appears only for a ledger-systemic drift, not for day changes', async () => {
    build.mockResolvedValue(detail({}, { subtitle: '5 approved payrolls with days changed after approval' }))
    await show()
    expect(screen.getByTestId('banner').textContent).not.toMatch(/payroll settings before sending anything back/)
  })

  it('shows no legacy line when there are none', async () => {
    await show()
    expect(screen.getByTestId('banner').textContent).not.toMatch(/before change-checking/)
  })

  it('passes ?page and ?per_page to the list as numbers, defaulting to 1 and 25', async () => {
    await show({ page: '2', per_page: '10' })
    expect(listProps.mock.calls[0][0].page).toBe(2)
    expect(listProps.mock.calls[0][0].perPage).toBe(10)
    cleanup()
    listProps.mockClear()
    await show()
    expect(listProps.mock.calls[0][0].page).toBe(1)
    expect(listProps.mock.calls[0][0].perPage).toBe(25)
  })
})
