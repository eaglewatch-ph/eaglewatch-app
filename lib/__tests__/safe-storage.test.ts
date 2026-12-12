/**
 * @vitest-environment jsdom
 */
// lib/safe-storage.ts must never throw — that is its entire job. The case that
// matters is a Chrome origin with "Cookies and site data" blocked, where the
// PROPERTY READ throws, not getItem. Each test below denies storage the same
// way the browser does and asserts the helper degrades instead of escaping.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  readStorage,
  writeStorage,
  removeStorage,
  readStorageJson,
  writeStorageJson,
  isStorageAvailable,
} from '@/lib/safe-storage'

const ORIGINAL = Object.getOwnPropertyDescriptor(window, 'localStorage')!

function denyStorage() {
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    get() {
      throw new DOMException(
        "Failed to read the 'localStorage' property from 'Window': Access is denied for this document.",
        'SecurityError',
      )
    },
  })
}

function restore() {
  Object.defineProperty(window, 'localStorage', ORIGINAL)
}

beforeEach(() => { restore(); localStorage.clear() })
afterEach(restore)

describe('safe-storage with working storage', () => {
  it('round-trips strings', () => {
    expect(writeStorage('k', 'v')).toBe(true)
    expect(readStorage('k')).toBe('v')
    removeStorage('k')
    expect(readStorage('k')).toBeNull()
  })

  it('round-trips JSON and falls back on corrupt JSON', () => {
    expect(writeStorageJson('j', { a: 1 })).toBe(true)
    expect(readStorageJson('j', null)).toEqual({ a: 1 })
    localStorage.setItem('bad', '{not json')
    expect(readStorageJson('bad', 'fallback')).toBe('fallback')
  })

  it('uses sessionStorage when asked', () => {
    writeStorage('s', '1', 'session')
    expect(sessionStorage.getItem('s')).toBe('1')
    expect(readStorage('s', 'session')).toBe('1')
    expect(readStorage('s', 'local')).toBeNull()
  })

  it('reports availability', () => {
    expect(isStorageAvailable()).toBe(true)
  })
})

describe('safe-storage when the origin is denied site data', () => {
  beforeEach(denyStorage)

  it('readStorage returns null instead of throwing', () => {
    expect(() => readStorage('k')).not.toThrow()
    expect(readStorage('k')).toBeNull()
  })

  it('writeStorage reports the dropped write instead of throwing', () => {
    expect(() => writeStorage('k', 'v')).not.toThrow()
    expect(writeStorage('k', 'v')).toBe(false)
  })

  it('removeStorage is a no-op instead of throwing', () => {
    expect(() => removeStorage('k')).not.toThrow()
  })

  it('readStorageJson returns the fallback', () => {
    expect(readStorageJson('k', { fallback: true })).toEqual({ fallback: true })
  })

  it('writeStorageJson returns false', () => {
    expect(writeStorageJson('k', { a: 1 })).toBe(false)
  })

  it('isStorageAvailable is false', () => {
    expect(isStorageAvailable()).toBe(false)
  })
})

describe('safe-storage when setItem throws (quota exceeded)', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: {
        getItem: () => 'stored',
        setItem: () => { throw new DOMException('QuotaExceededError', 'QuotaExceededError') },
        removeItem: () => {},
      },
    })
  })

  it('still reads, and reports the failed write', () => {
    expect(readStorage('k')).toBe('stored')
    expect(writeStorage('k', 'v')).toBe(false)
    expect(isStorageAvailable()).toBe(false)
  })
})

describe('safe-storage guards the trap that caused the outage', () => {
  it('survives a global where even `typeof localStorage` throws', () => {
    denyStorage()
    // The idiom this replaces. Proves the hazard is real, not theoretical.
    expect(() => typeof (window as unknown as { localStorage: unknown }).localStorage).toThrow()
    // The helper, on the same global.
    expect(readStorage('k')).toBeNull()
  })
})
