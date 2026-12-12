/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { _resetOfflineDBForTests, idbClear, idbGet, openOfflineDB } from '@/lib/offline/idb'
import { DATA_OWNER_META_KEY, readDataOwner, writeDataOwner } from '@/lib/offline/data-owner'

beforeEach(async () => {
  vi.restoreAllMocks()
  _resetOfflineDBForTests()
  await openOfflineDB()
  await idbClear('meta')
})

describe('meta.dataOwner', () => {
  it('is null before anything was stamped', async () => {
    expect(await readDataOwner()).toBeNull()
  })

  it('write then read round-trips, and a later write replaces', async () => {
    expect(await writeDataOwner('A')).toBe(true)
    expect(await readDataOwner()).toBe('A')
    expect(await writeDataOwner('B')).toBe(true)
    expect(await readDataOwner()).toBe('B')
    expect((await idbGet<{ key: string }>('meta', DATA_OWNER_META_KEY))?.key).toBe('dataOwner')
  })

  it('a failing write reports false and never throws', async () => {
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => { throw new Error('quota') })
    expect(await writeDataOwner('A')).toBe(false)
  })

  it('a non-string stored value reads as null', async () => {
    const db = await openOfflineDB()
    await new Promise<void>((resolve) => {
      const tx = db!.transaction('meta', 'readwrite')
      tx.objectStore('meta').put({ key: 'dataOwner', value: { not: 'a string' } })
      tx.oncomplete = () => resolve()
    })
    expect(await readDataOwner()).toBeNull()
  })
})
