import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'
import { AuthAsOfBar } from '../AuthAsOfBar'

let url = ''
const navigations: string[] = []
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(url),
  usePathname: () => '/d',
  useRouter: () => ({ replace: (h: string) => { navigations.push(h) }, push: (h: string) => { navigations.push(h) } }),
}))

const TODAY = '2026-10-06'
type Props = Parameters<typeof AuthAsOfBar>[0]
const base: Props = { asOf: TODAY, isToday: true, today: TODAY, rangeTo: TODAY, adjusted: false, closedSince: 0, undatedClosed: 0, closedPeriod: 0, dataCompletenessHref: null }
const DC = '/dashboard/admin/clients/detachments/maintenance/data-completeness'
const bar = (over: Partial<Props> = {}) => <AuthAsOfBar {...base} {...over} />
const dateInput = () => screen.getByLabelText('Date') as HTMLInputElement

describe('AuthAsOfBar', () => {
  beforeEach(() => {
    url = ''
    navigations.length = 0
    __resetUrlParamsOptimistic()
    vi.spyOn(window.history, 'replaceState').mockImplementation(() => {})
  })

  it('renders the label, the date (capped at today) and a disabled Today button when already today', () => {
    render(bar())
    expect(screen.getByText('IDOF authorization as of')).toBeTruthy()
    expect(dateInput().value).toBe(TODAY)
    expect(dateInput().max).toBe(TODAY)
    expect((screen.getByRole('button', { name: 'Today' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText('Today (Oct 6, 2026)')).toBeTruthy()
    // nothing is overridden → no "scheduled figures are today's…" note
    expect(screen.queryByText(/scheduled figures are today/i)).toBeNull()
  })

  it('picking a date commits ?asof by NAVIGATING (it is server-read) and preserves every other param', () => {
    url = 'sa=Cruz&q=mcdo&page=2&from=2026-09-01&to=2026-09-30&as=emp-1'
    render(bar())
    fireEvent.change(dateInput(), { target: { value: '2026-09-15' } })
    expect(navigations).toHaveLength(1)
    const sp = new URLSearchParams(navigations[0].split('?')[1])
    expect(sp.get('asof')).toBe('2026-09-15')
    for (const [k, v] of [['sa', 'Cruz'], ['q', 'mcdo'], ['page', '2'], ['from', '2026-09-01'], ['to', '2026-09-30'], ['as', 'emp-1']]) expect(sp.get(k)).toBe(v)
    expect(window.history.replaceState).not.toHaveBeenCalled() // not a shallow write
  })

  it('a half-typed / empty value is not committed', () => {
    render(bar())
    fireEvent.change(dateInput(), { target: { value: '' } })
    expect(navigations).toHaveLength(0)
  })

  it('choosing today clears the param instead of writing the default', () => {
    url = 'sa=Cruz&asof=2026-09-15'
    render(bar({ asOf: '2026-09-15', isToday: false }))
    fireEvent.change(dateInput(), { target: { value: TODAY } })
    const sp = new URLSearchParams(navigations[0].split('?')[1])
    expect(sp.has('asof')).toBe(false)
    expect(sp.get('sa')).toBe('Cruz')
  })

  it('Today clears ?asof (keeping the rest) and is enabled only when the date is in the past', () => {
    url = 'sa=Cruz&from=2026-09-01&to=2026-09-30&asof=2026-09-15'
    render(bar({ asOf: '2026-09-15', isToday: false }))
    const today = screen.getByRole('button', { name: 'Today' }) as HTMLButtonElement
    expect(today.disabled).toBe(false)
    fireEvent.click(today)
    const sp = new URLSearchParams(navigations[0].split('?')[1])
    expect(sp.has('asof')).toBe(false)
    expect(sp.get('sa')).toBe('Cruz')
    expect(sp.get('from')).toBe('2026-09-01')
  })

  it('"Use range end" shows only when the range ends before today, and sets ?asof to it', () => {
    const { unmount } = render(bar())
    expect(screen.queryByRole('button', { name: /Use range end/ })).toBeNull()
    unmount()
    url = 'from=2026-09-01&to=2026-09-30'
    render(bar({ rangeTo: '2026-09-30' }))
    const btn = screen.getByRole('button', { name: 'Use range end (Sep 30)' }) as HTMLButtonElement
    expect(btn.disabled).toBe(false)
    fireEvent.click(btn)
    const sp = new URLSearchParams(navigations[0].split('?')[1])
    expect(sp.get('asof')).toBe('2026-09-30')
    expect(sp.get('from')).toBe('2026-09-01')
  })

  it('"Use range end" is disabled when it is already the as-of date', () => {
    render(bar({ asOf: '2026-09-30', isToday: false, rangeTo: '2026-09-30' }))
    expect((screen.getByRole('button', { name: /Use range end/ }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('a past date explains that Scheduled stays today and that the cohort is the stores active on that date', () => {
    render(bar({ asOf: '2026-09-01', isToday: false }))
    expect(screen.getByText("Authorized figures are the IDOF ledger on Sep 1, 2026; scheduled figures are today's duty windows. Covers stores active on Sep 1, 2026.")).toBeTruthy()
    // no closed stores → no closed-since line
    expect(screen.queryByText(/closed since this date/)).toBeNull()
    expect(screen.queryByText(/no termination date/)).toBeNull()
  })

  it('off-today the hint adds the closed-since / undated-closed note', () => {
    render(bar({ asOf: '2026-09-01', isToday: false, closedSince: 1, undatedClosed: 2 }))
    expect(screen.getByText(/Includes 1 store closed since this date\. 2 closed stores have no termination date and are left out\./)).toBeTruthy()
  })

  it('off-today the hint says how many stores were left out because they were closed on that date', () => {
    const { unmount } = render(bar({ asOf: '2026-09-10', isToday: false, closedPeriod: 1 }))
    expect(screen.getByText('1 store was closed on that date (it reopened later) and is left out.')).toBeTruthy()
    unmount()
    render(bar({ asOf: '2026-09-10', isToday: false, closedPeriod: 2 }))
    expect(screen.getByText('2 stores were closed on that date (they reopened later) and are left out.')).toBeTruthy()
  })

  it('no closed-period line when closedPeriod is 0, and none on today', () => {
    const { unmount } = render(bar({ asOf: '2026-09-10', isToday: false, closedPeriod: 0 }))
    expect(screen.queryByText(/reopened later/)).toBeNull()
    unmount()
    render(bar({ closedPeriod: 2 }))
    expect(screen.queryByText(/reopened later/)).toBeNull()
  })

  it('the Data Completeness link renders only with a href AND undated closed stores', () => {
    const past = { asOf: '2026-09-01', isToday: false }
    const { unmount: u1 } = render(bar({ ...past, undatedClosed: 2, dataCompletenessHref: DC }))
    expect(screen.getByRole('link', { name: 'Add termination dates' }).getAttribute('href')).toBe(DC)
    u1()
    const { unmount: u2 } = render(bar({ ...past, undatedClosed: 2, dataCompletenessHref: null }))
    expect(screen.queryByRole('link', { name: 'Add termination dates' })).toBeNull()
    u2()
    render(bar({ ...past, closedSince: 1, undatedClosed: 0, dataCompletenessHref: DC }))
    expect(screen.queryByRole('link', { name: 'Add termination dates' })).toBeNull()
    expect(screen.getByText(/Includes 1 store closed since this date\./)).toBeTruthy()
  })

  it('today shows no hint block at all, whatever the closed counts say', () => {
    render(bar({ closedSince: 1, undatedClosed: 2, dataCompletenessHref: DC }))
    expect(screen.queryByText(/closed since this date/)).toBeNull()
    expect(screen.queryByRole('link', { name: 'Add termination dates' })).toBeNull()
  })

  it('shows a note when the server adjusted the requested date', () => {
    const { unmount } = render(bar())
    expect(screen.queryByText(/showing today/)).toBeNull()
    unmount()
    render(bar({ adjusted: true }))
    expect(screen.getByText(/invalid or in the future.*showing today/)).toBeTruthy()
  })

  it('re-seeds the input when the server sends a different date', () => {
    const { rerender } = render(bar({ asOf: '2026-09-15', isToday: false }))
    expect(dateInput().value).toBe('2026-09-15')
    rerender(bar({ asOf: '2026-09-20', isToday: false }))
    expect(dateInput().value).toBe('2026-09-20')
  })

  it('keeps a half-typed value while the input is focused and the server sends a DIFFERENT date', () => {
    const { rerender } = render(bar({ asOf: '2026-09-15', isToday: false }))
    dateInput().focus()
    expect(document.activeElement).toBe(dateInput())
    fireEvent.change(dateInput(), { target: { value: '' } }) // user cleared it, mid-edit
    rerender(bar({ asOf: '2026-09-20', isToday: false })) // the asOf prop changed → the re-seed effect runs
    expect(dateInput().value).toBe('')
  })

  it('re-seeds a half-typed value once the input has lost focus', () => {
    const { rerender } = render(bar({ asOf: '2026-09-15', isToday: false }))
    dateInput().focus()
    fireEvent.change(dateInput(), { target: { value: '' } })
    dateInput().blur()
    rerender(bar({ asOf: '2026-09-20', isToday: false }))
    expect(dateInput().value).toBe('2026-09-20')
  })

  it('re-seeds when a committed navigation settles on the SAME date (the server clamped the request; props never change)', () => {
    url = 'asof=2026-09-15'
    render(bar({ asOf: '2026-09-15', isToday: false }))
    // a full date commits → navigation; the server answers with the unchanged asOf, so only the pending-settle effect can re-seed
    fireEvent.change(dateInput(), { target: { value: '2026-09-20' } })
    expect(navigations).toHaveLength(1)
    expect(dateInput().value).toBe('2026-09-15')
  })

  it('Today stays ENABLED when the server adjusted a bad ?asof, and clears the param', () => {
    url = 'sa=Cruz&asof=2099-01-01'
    render(bar({ asOf: TODAY, isToday: true, adjusted: true }))
    const today = screen.getByRole('button', { name: 'Today' }) as HTMLButtonElement
    expect(today.disabled).toBe(false)
    fireEvent.click(today)
    expect(navigations).toHaveLength(1)
    const sp = new URLSearchParams(navigations[0].split('?')[1])
    expect(sp.has('asof')).toBe(false)
    expect(sp.get('sa')).toBe('Cruz')
  })
})
