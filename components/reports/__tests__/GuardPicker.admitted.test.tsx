import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup, act } from '@testing-library/react'
import { _resetOfflineDBForTests, openOfflineDB, idbClear, idbBulkPut, idbPut } from '@/lib/offline/idb'
import type { LocalSession } from '@/lib/offline/local-session'

// GuardPicker hydrates its pool from the IndexedDB employee cache when the server pool is
// empty (offline cold open). That roster is per-user, so it must reach the picker only when
// the cookie names the user it was stamped for (Fable F3a).
const session = vi.hoisted(() => ({ current: { kind: 'user', id: 'A' } as LocalSession }))
vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => session.current }))
vi.mock('@/lib/offline/use-online-status', () => ({ useOnlineStatus: () => false, isOnline: () => false }))

import GuardPicker from '../GuardPicker'

const roster = [
  { id: 'g1', full_name: 'Roster, Aaron', guard_code: 'G-1' },
  { id: 'g2', full_name: 'Roster, Bea', guard_code: 'G-2' },
]

const ui = () => <GuardPicker guardIdName="guard_id" guardNameName="guard_name" guards={[]} />
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 60)) })

beforeEach(async () => {
  _resetOfflineDBForTests()
  await openOfflineDB()
  await idbClear('employees')
  await idbClear('meta')
  await idbBulkPut('employees', roster)
  await idbPut('meta', { key: 'employeesOwner', value: 'A' })
  session.current = { kind: 'user', id: 'A' }
})
afterEach(() => cleanup())

describe('GuardPicker over the cached employees roster', () => {
  it('under the stamped user the cached guards fill the pool (control)', async () => {
    render(ui())
    await settle()
    expect(screen.getByText(/Roster, Aaron/)).toBeTruthy()
  })

  it("GuardPicker under cookie B with A's roster -> empty pool", async () => {
    session.current = { kind: 'user', id: 'B' }
    render(ui())
    await settle()
    expect(screen.queryByText(/Roster, Aaron/)).toBeNull()
    expect(screen.queryByText(/Roster, Bea/)).toBeNull()
  })

  it('under an unknown cookie the pool stays empty', async () => {
    session.current = { kind: 'unknown' }
    render(ui())
    await settle()
    expect(screen.queryByText(/Roster, Aaron/)).toBeNull()
  })
})
