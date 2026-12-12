import { describe, it, expect } from 'vitest'
import { pageSizeStorageKey } from './page-size-memory'

describe('pageSizeStorageKey', () => {
  it('namespaces by the config storageKey/title, matching the queue-cols:/queue-view: convention', () => {
    expect(pageSizeStorageKey('guard-movement')).toBe('queue-per-page:guard-movement')
  })

  it('is stable/distinct per key (no collisions between different pages)', () => {
    expect(pageSizeStorageKey('guard-request')).not.toBe(pageSizeStorageKey('guard-movement'))
  })
})
