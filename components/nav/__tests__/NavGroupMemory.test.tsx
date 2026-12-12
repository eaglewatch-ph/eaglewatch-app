import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { renderToString } from 'react-dom/server'

// Owner 2026-10-08: remember which sidebar groups each person keeps open.
let pathname = '/dashboard'
vi.mock('next/navigation', () => ({ usePathname: () => pathname }))
const save = vi.fn(async (_groups: string[]) => ({ ok: true as const }))
const reset = vi.fn(async (_o: string) => ({ ok: true as const }))
vi.mock('@/lib/settings/nav-open-groups-actions', () => ({
  saveNavOpenGroups: (_o: string, g: string[]) => save(g),
  resetNavOpenGroups: (o: string) => reset(o),
}))

import NavGroupMemory, { NAV_GROUPS_SAVE_DELAY_MS, useNavGroupMemory, useNavGroupState } from '../NavGroupMemory'
import NavGroup from '../NavGroup'

beforeEach(() => {
  vi.useFakeTimers()
  pathname = '/dashboard'
  last.reset = undefined
  reset.mockReset(); reset.mockImplementation(async () => ({ ok: true as const }))
  save.mockReset(); save.mockImplementation(async () => ({ ok: true as const }))
})
afterEach(() => { cleanup(); vi.useRealTimers() })

const GROUPS = [
  { label: 'Clients', paths: ['/dashboard/admin/clients'] },
  { label: 'Security Assistant', paths: ['/dashboard/reports/securityassistant'] },
]
const last: { reset?: unknown } = {}
function Probe() {
  const a = useNavGroupMemory()
  const s = useNavGroupState()
  return (
    <div>
      <button onClick={a.collapseAll}>collapse</button>
      <button onClick={a.expandAll}>expand</button>
      <button onClick={() => { void a.reset().then((r) => { last.reset = r }) }}>reset</button>
      <output data-testid="state">{JSON.stringify(s)}</output>
    </div>
  )
}
const state = () => JSON.parse(screen.getByTestId('state').textContent!)

function tree(initial: string[] | null, persist = true) {
  return (
    <NavGroupMemory initial={initial} persist={persist} ownerId="u1" visibleGroups={GROUPS}>
      <Probe />
      <NavGroup label="Clients" paths={['/dashboard/admin/clients']}><a href="/c">Companies</a></NavGroup>
      <NavGroup label="Security Assistant" paths={['/dashboard/reports/securityassistant']}><a href="/p">Payroll</a></NavGroup>
    </NavGroupMemory>
  )
}
const header = (name: string) => screen.getByRole('button', { name })
const expanded = (name: string) => header(name).getAttribute('aria-expanded')

describe('NavGroupMemory', () => {
  it('saved groups render open from the first paint; the rest stay closed', () => {
    render(tree(['Security Assistant']))
    expect(expanded('Security Assistant')).toBe('true')
    expect(expanded('Clients')).toBe('false')
  })

  it('never customised: only the group holding the current page opens', () => {
    pathname = '/dashboard/admin/clients/companies'
    render(tree(null))
    expect(expanded('Clients')).toBe('true')
    expect(expanded('Security Assistant')).toBe('false')
  })

  it('a burst of toggles saves once, after the delay, with the whole set', async () => {
    render(tree(['Clients']))
    fireEvent.click(header('Security Assistant')) // open
    fireEvent.click(header('Clients'))            // close
    expect(save).not.toHaveBeenCalled()
    await act(async () => { vi.advanceTimersByTime(NAV_GROUPS_SAVE_DELAY_MS) })
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith(['Security Assistant'])
  })

  it('does not save while viewing as someone else', async () => {
    const { rerender } = render(tree(null, false))
    fireEvent.click(header('Clients'))
    expect(expanded('Clients')).toBe('true') // still works on screen
    await act(async () => { vi.advanceTimersByTime(NAV_GROUPS_SAVE_DELAY_MS * 2) })
    expect(save).not.toHaveBeenCalled()
    rerender(tree(null, false))
    fireEvent.click(screen.getByText('collapse'))
    await act(async () => { vi.advanceTimersByTime(NAV_GROUPS_SAVE_DELAY_MS * 2) })
    expect(save).not.toHaveBeenCalled()
  })

  it('leaving inside the delay still saves', () => {
    const { unmount } = render(tree(null))
    fireEvent.click(header('Clients'))
    unmount()
    expect(save).toHaveBeenCalledWith(['Clients'])
  })

  it('a rejected save (retired action id after a deploy) is swallowed', async () => {
    save.mockRejectedValueOnce(new Error('Server action not found'))
    render(tree(null))
    fireEvent.click(header('Clients'))
    await act(async () => { vi.advanceTimersByTime(NAV_GROUPS_SAVE_DELAY_MS) })
    expect(save).toHaveBeenCalledTimes(1) // no unhandled rejection fails the test run
  })

  it('navigating into a collapsed group opens it, without saving it', async () => {
    const { rerender } = render(tree([]))
    expect(expanded('Security Assistant')).toBe('false')
    pathname = '/dashboard/reports/securityassistant/payroll'
    rerender(tree([]))
    expect(expanded('Security Assistant')).toBe('true')
    await act(async () => { vi.advanceTimersByTime(NAV_GROUPS_SAVE_DELAY_MS) })
    expect(save).not.toHaveBeenCalled()
  })

  it('record() does not touch the saved set while viewing as someone else', () => {
    render(tree(['Clients'], false))
    fireEvent.click(header('Security Assistant'))
    expect(state().savedLabels).toEqual(['Clients'])
  })

  it('collapse all: closes every group except the current one, keeps only its saved state, saves once', async () => {
    pathname = '/dashboard/admin/clients/companies'
    render(tree(['Clients', 'Security Assistant']))
    fireEvent.click(screen.getByText('collapse'))
    expect(expanded('Clients')).toBe('true')
    expect(expanded('Security Assistant')).toBe('false')
    await act(async () => {})
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenLastCalledWith(['Clients'])
  })

  it('expand all: opens every visible group and saves exactly the visible labels', async () => {
    render(tree([]))
    fireEvent.click(screen.getByText('expand'))
    expect(expanded('Clients')).toBe('true')
    expect(expanded('Security Assistant')).toBe('true')
    await act(async () => {})
    expect(save).toHaveBeenLastCalledWith(['Clients', 'Security Assistant'])
  })

  it('canCollapse at first paint (SSR, before any report) comes from initial ∩ visible minus the current group', () => {
    // renderToString runs no effects, so this is exactly the server's answer.
    pathname = '/dashboard/admin/clients'
    const html = renderToString(tree(['Clients', 'Not Visible To Me']))
    const ssr = JSON.parse(new DOMParser().parseFromString(html, 'text/html').querySelector('[data-testid="state"]')!.textContent!)
    expect(ssr.canCollapse).toBe(false)          // the only saved+visible group is the current one
    expect(ssr.savedLabels).toEqual(['Clients']) // the invisible label never shows
    expect(ssr.groupCount).toBe(2)
    const html2 = renderToString(tree(['Security Assistant']))
    expect(JSON.parse(new DOMParser().parseFromString(html2, 'text/html').querySelector('[data-testid="state"]')!.textContent!).canCollapse).toBe(true)
  })

  it('canCollapse follows live toggles', async () => {
    render(tree([]))
    expect(state().canCollapse).toBe(false)
    fireEvent.click(header('Clients'))
    await act(async () => {})
    expect(state().canCollapse).toBe(true)
  })

  it('canExpand: true while any visible group is closed (the current page\'s group counts as open), independent of canCollapse', async () => {
    render(tree([]))
    expect(state()).toMatchObject({ canExpand: true, canCollapse: false })   // all closed
    fireEvent.click(header('Clients'))
    await act(async () => {})
    expect(state()).toMatchObject({ canExpand: true, canCollapse: true })    // partly open: both
    fireEvent.click(header('Security Assistant'))
    await act(async () => {})
    expect(state()).toMatchObject({ canExpand: false, canCollapse: true })   // all open
  })

  it('canExpand: the current group alone open and the rest closed offers Expand only', async () => {
    pathname = '/dashboard/admin/clients/companies'
    render(tree([]))
    await act(async () => {})
    expect(state()).toMatchObject({ canExpand: true, canCollapse: false })
  })

  it('canExpand after mount counts the current page\'s group too: the person closed it, everything else is open', async () => {
    pathname = '/dashboard/admin/clients'
    render(tree(['Security Assistant']))
    await act(async () => {})
    expect(state()).toMatchObject({ canExpand: false })   // both open (Clients holds the current page)
    fireEvent.click(header('Clients'))                // NavGroup lets the person close the current page\'s group
    await act(async () => {})
    expect(expanded('Clients')).toBe('false')
    expect(state()).toMatchObject({ canExpand: true })
  })

  it('canExpand at first paint (SSR) comes from saved ∩ visible, the current group counted open', () => {
    pathname = '/dashboard/admin/clients'
    const read = (html: string) => JSON.parse(new DOMParser().parseFromString(html, 'text/html').querySelector('[data-testid=state]')!.textContent!)
    expect(read(renderToString(tree([]))).canExpand).toBe(true)                                  // Security Assistant closed
    expect(read(renderToString(tree(['Security Assistant']))).canExpand).toBe(false)             // both open (Clients is current)
  })

  it('reset cancels a pending debounced save and writes NULL; nothing older lands after it', async () => {
    render(tree([]))
    fireEvent.click(header('Clients'))           // timer pending
    fireEvent.click(screen.getByText('reset'))
    await act(async () => { vi.advanceTimersByTime(NAV_GROUPS_SAVE_DELAY_MS * 2) })
    expect(reset).toHaveBeenCalledWith('u1')
    expect(save).not.toHaveBeenCalled()
    expect(expanded('Clients')).toBe('false')
    expect(state().savedLabels).toEqual([])
    expect(last.reset).toEqual({ ok: true })
  })

  it('reset lands after an in-flight save, and a toggle after reset lands after it (A → NULL → B)', async () => {
    const order: string[] = []
    let releaseA!: () => void
    save.mockImplementationOnce(async (g) => { order.push(`save:${g.join(',')}`); await new Promise<void>((r) => { releaseA = r }); return { ok: true as const } })
    save.mockImplementation(async (g) => { order.push(`save:${g.join(',')}`); return { ok: true as const } })
    reset.mockImplementation(async () => { order.push('reset'); return { ok: true as const } })
    render(tree([]))
    fireEvent.click(header('Clients'))
    await act(async () => { vi.advanceTimersByTime(NAV_GROUPS_SAVE_DELAY_MS) }) // A in flight
    fireEvent.click(screen.getByText('reset'))
    fireEvent.click(header('Security Assistant'))
    await act(async () => { vi.advanceTimersByTime(NAV_GROUPS_SAVE_DELAY_MS) })
    await act(async () => { releaseA() })
    await act(async () => {})
    expect(order).toEqual(['save:Clients', 'reset', 'save:Security Assistant'])
  })

  it('a failed newest save is retried once on unmount; a superseded failure is not', async () => {
    save.mockResolvedValueOnce({ error: 'boom' } as never)
    const { unmount } = render(tree([]))
    fireEvent.click(header('Clients'))
    await act(async () => { vi.advanceTimersByTime(NAV_GROUPS_SAVE_DELAY_MS) })
    await act(async () => {})
    expect(save).toHaveBeenCalledTimes(1)
    unmount()
    await act(async () => {})
    expect(save).toHaveBeenCalledTimes(2)
    expect(save).toHaveBeenLastCalledWith(['Clients'])
  })

  it('an older failed save that a newer write supersedes is not retried on unmount', async () => {
    let failA!: () => void
    let releaseB!: () => void
    save.mockImplementationOnce(() => new Promise((_, rej) => { failA = () => rej(new Error('boom')) }))
    save.mockImplementationOnce(() => new Promise((res) => { releaseB = () => res({ ok: true as const }) }))
    const { unmount } = render(tree([]))
    fireEvent.click(header('Clients'))
    await act(async () => { vi.advanceTimersByTime(NAV_GROUPS_SAVE_DELAY_MS) })          // A in flight
    fireEvent.click(header('Security Assistant'))
    await act(async () => { vi.advanceTimersByTime(NAV_GROUPS_SAVE_DELAY_MS) })          // B queued behind A
    await act(async () => { failA() })                                                    // A fails; B now in flight
    expect(save).toHaveBeenCalledTimes(2)
    unmount()                                                                             // newest write (B) has not failed
    await act(async () => { releaseB() })
    await act(async () => {})
    expect(save).toHaveBeenCalledTimes(2)                                                 // no retry
  })

  it('expand all / collapse all while viewing as someone else: nothing saved, saved set untouched', async () => {
    render(tree(['Clients'], false))
    fireEvent.click(screen.getByText('expand'))
    await act(async () => { vi.advanceTimersByTime(NAV_GROUPS_SAVE_DELAY_MS * 2) })
    expect(state().savedLabels).toEqual(['Clients'])
    fireEvent.click(screen.getByText('collapse'))
    await act(async () => { vi.advanceTimersByTime(NAV_GROUPS_SAVE_DELAY_MS * 2) })
    expect(state().savedLabels).toEqual(['Clients'])
    expect(save).not.toHaveBeenCalled()
  })

  it('nothing unsaved → no save on unmount', async () => {
    const { unmount } = render(tree([]))
    fireEvent.click(header('Clients'))
    await act(async () => { vi.advanceTimersByTime(NAV_GROUPS_SAVE_DELAY_MS) })
    await act(async () => {})
    unmount()
    await act(async () => {})
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('reset while viewing as someone else does nothing and says so', async () => {
    render(tree(['Clients'], false))
    fireEvent.click(screen.getByText('reset'))
    await act(async () => {})
    expect(reset).not.toHaveBeenCalled()
    expect(last.reset).toEqual({ error: 'Not available while viewing as someone else.' })
  })
})
