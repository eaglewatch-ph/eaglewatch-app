import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

// Undo of "Reset sidebar": reset hands back the FULL saved set, restore() puts it back through the same serial queue.
vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard' }))
const save = vi.fn(async (_groups: string[]) => ({ ok: true as const }))
const reset = vi.fn(async (_o: string) => ({ ok: true as const }))
vi.mock('@/lib/settings/nav-open-groups-actions', () => ({
  saveNavOpenGroups: (_o: string, g: string[]) => save(g),
  resetNavOpenGroups: (o: string) => reset(o),
}))

import NavGroupMemory, { NAV_GROUPS_SAVE_DELAY_MS, useNavGroupMemory } from '../NavGroupMemory'
import NavGroup from '../NavGroup'

beforeEach(() => {
  vi.useFakeTimers()
  captured.previous = undefined; captured.restore = undefined; captured.reset = undefined
  reset.mockReset(); reset.mockImplementation(async () => ({ ok: true as const }))
  save.mockReset(); save.mockImplementation(async () => ({ ok: true as const }))
})
afterEach(() => { cleanup(); vi.useRealTimers() })

const GROUPS = [
  { label: 'Clients', paths: ['/dashboard/admin/clients'] },
  { label: 'Security Assistant', paths: ['/dashboard/reports/securityassistant'] },
]
const captured: { previous?: string[]; restore?: unknown; reset?: unknown } = {}
function Probe({ undoTo }: { undoTo: string[] }) {
  const a = useNavGroupMemory()
  return (
    <div>
      <button onClick={() => { void a.reset((p) => { captured.previous = p }).then((r) => { captured.reset = r }) }}>reset</button>
      <button onClick={() => { void a.restore(undoTo).then((r) => { captured.restore = r }) }}>restore</button>
    </div>
  )
}
function tree(initial: string[] | null, persist = true, undoTo: string[] = ['Clients']) {
  return (
    <NavGroupMemory initial={initial} persist={persist} ownerId="u1" visibleGroups={GROUPS}>
      <Probe undoTo={undoTo} />
      <NavGroup label="Clients" paths={['/dashboard/admin/clients']}><a href="/c">Companies</a></NavGroup>
      <NavGroup label="Security Assistant" paths={['/dashboard/reports/securityassistant']}><a href="/p">Payroll</a></NavGroup>
    </NavGroupMemory>
  )
}
const expanded = (name: string) => screen.getByRole('button', { name }).getAttribute('aria-expanded')

describe('NavGroupMemory reset → restore (Undo)', () => {
  it('reset reports the FULL saved set as it was, including groups this viewer cannot see', async () => {
    render(tree(['Clients', 'Hidden group']))
    await act(async () => { fireEvent.click(screen.getByText('reset')) })
    expect(captured.previous?.slice().sort()).toEqual(['Clients', 'Hidden group'])
    expect(captured.reset).toEqual({ ok: true })
  })

  it('reset reports nothing when nothing was saved (so there is nothing to undo)', async () => {
    render(tree(null))
    await act(async () => { fireEvent.click(screen.getByText('reset')) })
    expect(captured.previous).toBeUndefined()
  })

  it('reset reports nothing when the write failed', async () => {
    reset.mockResolvedValueOnce({ error: 'boom' } as never)
    render(tree(['Clients']))
    await act(async () => { fireEvent.click(screen.getByText('reset')) })
    expect(captured.previous).toBeUndefined()
  })

  it('restore goes through the same queue, after the reset: A → NULL → restore, never concurrent', async () => {
    const order: string[] = []
    let inFlight = 0, maxInFlight = 0
    const track = async (label: string, hold?: Promise<void>) => {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); order.push(label)
      if (hold) await hold
      inFlight--
      return { ok: true as const }
    }
    let releaseA!: () => void
    const holdA = new Promise<void>((r) => { releaseA = r })
    save.mockImplementationOnce((g) => track(`save:${g.join(',')}`, holdA))
    save.mockImplementation((g) => track(`save:${g.join(',')}`))
    reset.mockImplementation(() => track('reset'))
    render(tree([], true, ['Clients', 'Hidden group']))
    fireEvent.click(screen.getByRole('button', { name: 'Clients' }))
    await act(async () => { vi.advanceTimersByTime(NAV_GROUPS_SAVE_DELAY_MS) }) // A in flight
    fireEvent.click(screen.getByText('reset'))
    fireEvent.click(screen.getByText('restore'))
    await act(async () => { releaseA() })
    await act(async () => {})
    expect(order).toEqual(['save:Clients', 'reset', 'save:Clients,Hidden group'])
    expect(maxInFlight).toBe(1)
    expect(captured.restore).toEqual({ ok: true })
  })

  it('restore re-opens the restored groups in the live sidebar and leaves the others closed', async () => {
    render(tree(['Security Assistant'], true, ['Security Assistant']))
    expect(expanded('Security Assistant')).toBe('true')
    await act(async () => { fireEvent.click(screen.getByText('reset')) })
    expect(expanded('Security Assistant')).toBe('false')
    await act(async () => { fireEvent.click(screen.getByText('restore')) })
    expect(expanded('Security Assistant')).toBe('true')
    expect(expanded('Clients')).toBe('false')
    expect(save).toHaveBeenLastCalledWith(['Security Assistant'])
  })

  it('restore cancels a pending debounced save so it cannot land after the restore', async () => {
    render(tree([], true, ['Clients']))
    fireEvent.click(screen.getByRole('button', { name: 'Security Assistant' })) // timer pending
    await act(async () => { fireEvent.click(screen.getByText('restore')) })
    await act(async () => { vi.advanceTimersByTime(NAV_GROUPS_SAVE_DELAY_MS * 2) })
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith(['Clients'])
  })

  it('a failed restore says so', async () => {
    save.mockResolvedValueOnce({ error: 'boom' } as never)
    render(tree([], true, ['Clients']))
    await act(async () => { fireEvent.click(screen.getByText('restore')) })
    expect(captured.restore).toEqual({ error: 'boom' })
  })

  it('restore while viewing as someone else does nothing and says so', async () => {
    render(tree(['Clients'], false))
    await act(async () => { fireEvent.click(screen.getByText('restore')) })
    expect(save).not.toHaveBeenCalled()
    expect(captured.restore).toEqual({ error: 'Not available while viewing as someone else.' })
  })
})
