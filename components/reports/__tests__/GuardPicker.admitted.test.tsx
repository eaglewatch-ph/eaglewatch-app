import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react'
import { _resetOfflineDBForTests, openOfflineDB, idbClear, idbBulkPut, idbPut } from '@/lib/offline/idb'
import type { LocalSession } from '@/lib/offline/local-session'
import { searchEmployees } from '@/lib/employee-search'

// GuardPicker searches the server online and the IndexedDB employee cache offline. That roster
// is per-user, so it must reach the picker only when the cookie names the user it was stamped
// for (Fable F3a), and only guards from it may be offered as the inspected guard.
const session = vi.hoisted(() => ({ current: { kind: 'user', id: 'A' } as LocalSession }))
const net = vi.hoisted(() => ({ online: false }))
vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => session.current }))
vi.mock('@/lib/offline/use-online-status', () => ({ useOnlineStatus: () => net.online, isOnline: () => net.online }))
vi.mock('@/lib/employee-search', () => ({
  searchEmployees: vi.fn(async () => []),
  getEmployeeById: vi.fn(async () => null),
}))

import GuardPicker from '../GuardPicker'

const cached = (id: string, full_name: string, employee_type: string) => ({
  id, full_name, name_lc: full_name.toLowerCase(), employee_type, status: 'on_duty', guard_code: `G-${id}`,
  previous_guard_codes: null, position: null, photo_url: null, detachment_id: null, detachment_name: null,
  is_placeholder: false,
})
const roster = [cached('g1', 'Roster, Aaron', 'guard'), cached('g2', 'Roster, Bea', 'guard')]

const ui = (props: Partial<React.ComponentProps<typeof GuardPicker>> = {}) => (
  <GuardPicker guardIdName="guard_id" guardNameName="guard_name" {...props} />
)
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 60)) })
const type = (text: string) => fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: text } })
// Waits past the search debounce and the roster read.
const searched = () => act(async () => { await new Promise((r) => setTimeout(r, 450)) })
const hidden = (container: HTMLElement, name: string) =>
  (container.querySelector(`input[type="hidden"][name="${name}"]`) as HTMLInputElement).value
// What the form would send.
const sent = (container: HTMLElement) => [hidden(container, 'guard_id'), hidden(container, 'guard_name')]
const tap = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const freeBox = () => screen.getByPlaceholderText("Enter guard's full name") as HTMLInputElement

beforeEach(async () => {
  _resetOfflineDBForTests()
  await openOfflineDB()
  await idbClear('employees')
  await idbClear('meta')
  await idbBulkPut('employees', roster)
  await idbPut('meta', { key: 'employeesOwner', value: 'A' })
  session.current = { kind: 'user', id: 'A' }
  net.online = false
  vi.mocked(searchEmployees).mockReset()
  vi.mocked(searchEmployees).mockResolvedValue([])
})
afterEach(() => cleanup())

describe('GuardPicker over the cached employees roster', () => {
  it('under the stamped user the cached guards fill the pool (control)', async () => {
    render(ui())
    type('Roster')
    await searched()
    expect(screen.getByText(/Roster, Aaron/)).toBeTruthy()
  })

  it("GuardPicker under cookie B with A's roster -> empty pool", async () => {
    session.current = { kind: 'user', id: 'B' }
    render(ui())
    type('Roster')
    await searched()
    expect(screen.queryByText(/Roster, Aaron/)).toBeNull()
    expect(screen.queryByText(/Roster, Bea/)).toBeNull()
  })

  it('under an unknown cookie the pool stays empty', async () => {
    session.current = { kind: 'unknown' }
    render(ui())
    type('Roster')
    await searched()
    expect(screen.queryByText(/Roster, Aaron/)).toBeNull()
  })

  // Failure caught (#376): office staff, supervisors or SAs offered as the inspected guard.
  it('offline, only guards are offered from the cached roster', async () => {
    await idbBulkPut('employees', [
      cached('o1', 'Roster, Cora', 'office_staff'),
      cached('s1', 'Roster, Dante', 'supervisor'),
      cached('a1', 'Roster, Elena', 'sa'),
    ])
    render(ui())
    type('Roster')
    await searched()
    expect(screen.getByText(/Roster, Aaron/)).toBeTruthy()
    expect(screen.queryByText(/Roster, Cora/)).toBeNull()
    expect(screen.queryByText(/Roster, Dante/)).toBeNull()
    expect(screen.queryByText(/Roster, Elena/)).toBeNull()
  })
})

describe('GuardPicker on an inspection form', () => {
  // Failure caught (#383): editing an inspection drops the saved guard link because that guard is not in a loaded list.
  it('keeps the saved guard when no roster is loaded', async () => {
    net.online = true
    await idbClear('employees')
    const { container } = render(ui({ defaultGuardId: 'g9', defaultGuardName: 'Saved, Gina' }))
    await settle()
    expect(hidden(container, 'guard_id')).toBe('g9')
    expect(hidden(container, 'guard_name')).toBe('Saved, Gina')
  })

  // Failure caught (#383): a guard past the first 1,000 rows cannot be picked, or a pick does not reach the form.
  it('online, searches guards on the server and submits the picked one', async () => {
    net.online = true
    vi.mocked(searchEmployees).mockResolvedValue([cached('g9', 'Zamora, Gina', 'guard')])
    const onPick = vi.fn()
    const { container } = render(ui({ onPick }))
    type('Zamora')
    await searched()
    expect(searchEmployees).toHaveBeenCalledWith('Zamora', { employeeTypes: ['guard'], excludePlaceholders: true })
    fireEvent.click(screen.getByText('Zamora, Gina'))
    expect(hidden(container, 'guard_id')).toBe('g9')
    expect(hidden(container, 'guard_name')).toBe('Zamora, Gina')
    expect(onPick).toHaveBeenLastCalledWith({ id: 'g9', name: 'Zamora, Gina' })
    // Re-tapping the mode already on screen keeps the pick.
    tap('Pick from list')
    expect(sent(container)).toEqual(['g9', 'Zamora, Gina'])
    tap('Clear selection')
    expect(sent(container)).toEqual(['', ''])
  })

  // Failure caught: Change, then Save with nothing picked, keeps the old name and silently drops the guard link.
  it('Change with nothing picked submits neither the saved id nor the saved name', () => {
    const onPick = vi.fn()
    const { container } = render(ui({ defaultGuardId: 'g9', defaultGuardName: 'Saved, Gina', onPick }))
    tap('Clear selection')
    expect(sent(container)).toEqual(['', ''])
    expect(onPick).toHaveBeenLastCalledWith({ id: null, name: '' })
  })

  // Failure caught: a half-typed search is filed as the guard's name, unlinked.
  it('a half-typed search is never submitted as a name', async () => {
    const { container } = render(ui())
    type('Roster')
    await searched()
    expect(sent(container)).toEqual(['', ''])
    fireEvent.mouseDown(document.body)
    expect(sent(container)).toEqual(['', ''])
  })

  // Failure caught: spaces pass the required step and an inspection is filed with no guard at all.
  it('typed guard names are trimmed, so spaces alone submit nothing', () => {
    const onPick = vi.fn()
    const { container } = render(ui({ onPick }))
    tap('Type guard name')
    fireEvent.change(freeBox(), { target: { value: '   ' } })
    expect(sent(container)).toEqual(['', ''])
    fireEvent.change(freeBox(), { target: { value: '  Relief, Rey  ' } })
    expect(sent(container)).toEqual(['', 'Relief, Rey'])
    expect(screen.getByText('(free text)')).toBeTruthy()
    expect(onPick).toHaveBeenLastCalledWith({ id: null, name: 'Relief, Rey' })
  })

  // Failure caught: the '(loading…)' placeholder label is saved as the guard's name.
  it('a saved guard with no saved name never submits the loading label', async () => {
    const { container } = render(ui({ defaultGuardId: 'g9', defaultGuardName: null }))
    expect(sent(container)).toEqual(['g9', ''])
    await settle()
    expect(sent(container)).toEqual(['g9', ''])
  })

  // Failure caught: after switching modes the form still sends the value of the mode no longer on screen.
  it('switching modes drops the other mode value', () => {
    const onPick = vi.fn()
    const { container } = render(ui({ defaultGuardId: 'g9', defaultGuardName: 'Saved, Gina', onPick }))
    tap('Type guard name')
    expect(sent(container)).toEqual(['', ''])
    expect(onPick).toHaveBeenLastCalledWith({ id: null, name: '' })
    fireEvent.change(freeBox(), { target: { value: 'Relief, Rey' } })
    tap('Pick from list')
    expect(sent(container)).toEqual(['', ''])
    expect(onPick).toHaveBeenLastCalledWith({ id: null, name: '' })
    tap('Type guard name')
    expect(freeBox().value).toBe('')
  })

  // Failure caught: editing an inspection filed with a typed name loses the name.
  it('opens a saved typed name as typed text and submits it', () => {
    const { container } = render(ui({ defaultGuardName: 'Relief, Rey' }))
    expect(freeBox().value).toBe('Relief, Rey')
    expect(sent(container)).toEqual(['', 'Relief, Rey'])
  })
})
