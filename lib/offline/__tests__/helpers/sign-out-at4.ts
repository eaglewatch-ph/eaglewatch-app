// Shared by the three sign-out entry-point tests (AT4): seed everything a sign-out must clear
// or leave alone, then assert it. Needs `fake-indexeddb/auto` imported by the test file.
import { expect } from 'vitest'
import { _resetOfflineDBForTests, idbClear, idbGetAll, idbPut, openOfflineDB } from '@/lib/offline/idb'

export async function seedAt4(userId: string): Promise<void> {
  _resetOfflineDBForTests()
  await openOfflineDB()
  for (const s of ['meta', 'employees', 'detachments', 'queue'] as const) await idbClear(s)
  await idbPut('meta', { key: 'identity', value: { userId } })
  await idbPut('meta', { key: 'seed:identity', value: { nextSeq: 2, appliedSeq: 1, revision: 0 } })
  await idbPut('meta', { key: 'employeesOwner', value: userId })
  await idbPut('employees', { id: 'e1', full_name: 'Synthetic Guard' })
  await idbPut('queue', { id: 'q1', userId, status: 'pending' })
  window.localStorage.setItem(`ew:draft:v1:uir:${userId}`, '{"x":1}')
}

export async function expectAt4Cleared(userId: string): Promise<void> {
  // Everything is gone except the refresh counter, which is moved past every issued seq (#309), never deleted.
  expect(await idbGetAll<{ key: string }>('meta')).toEqual([{ key: 'seed:identity', value: { nextSeq: 3, appliedSeq: 2, revision: 1 } }])
  expect(await idbGetAll('employees')).toEqual([])
  expect((await idbGetAll<{ id: string }>('queue')).map((r) => r.id)).toEqual(['q1'])
  expect(window.localStorage.getItem(`ew:draft:v1:uir:${userId}`)).toBe('{"x":1}')
}
