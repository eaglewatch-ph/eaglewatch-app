import { describe, it, expect } from 'vitest'
import {
  isChunkLoadError,
  shouldReloadForChunkError,
  planChunkRecovery,
  CHUNK_RELOAD_WINDOW_MS,
} from './chunk-error'

describe('isChunkLoadError', () => {
  it('matches the Turbopack generic-Error message (the EWIAPP-C shape)', () => {
    // Real Sentry message — note it is a plain Error, name === 'Error'.
    expect(
      isChunkLoadError({
        name: 'Error',
        message:
          'Failed to load chunk /_next/static/chunks/c109e60e37091614.js?dpl=dpl_Hpbf4gcgggAF2FsUtbFDuP9itA6w from module 964893',
      }),
    ).toBe(true)
  })

  it('matches the webpack named ChunkLoadError', () => {
    expect(isChunkLoadError({ name: 'ChunkLoadError', message: 'Loading chunk 42 failed.' })).toBe(true)
    // …even without a message, on the name alone.
    expect(isChunkLoadError({ name: 'ChunkLoadError' })).toBe(true)
  })

  it('matches dynamic-import module failures', () => {
    expect(isChunkLoadError({ message: 'Importing a module script failed.' })).toBe(true)
    expect(isChunkLoadError({ message: 'error loading dynamically imported module: https://x/y.js' })).toBe(true)
    expect(isChunkLoadError({ message: 'Failed to fetch dynamically imported module' })).toBe(true)
  })

  it('does NOT match generic data-fetch / network errors (no blind reload)', () => {
    // These are RSC / Supabase fetch failures — must not trigger a reload.
    expect(isChunkLoadError({ name: 'TypeError', message: 'network error' })).toBe(false)
    expect(isChunkLoadError({ name: 'TypeError', message: 'Failed to fetch' })).toBe(false)
    expect(isChunkLoadError({ name: 'TypeError', message: 'Load failed' })).toBe(false)
  })

  it('is null/empty safe', () => {
    expect(isChunkLoadError(null)).toBe(false)
    expect(isChunkLoadError(undefined)).toBe(false)
    expect(isChunkLoadError({})).toBe(false)
    expect(isChunkLoadError({ message: '' })).toBe(false)
  })
})

describe('shouldReloadForChunkError (reload-loop guard)', () => {
  it('reloads when nothing is recorded yet', () => {
    expect(shouldReloadForChunkError(null, 1_000_000)).toBe(true)
    expect(shouldReloadForChunkError(NaN, 1_000_000)).toBe(true)
  })

  it('blocks a second reload inside the window', () => {
    const last = 1_000_000
    // 5s later — still inside the 30s window → do not reload again.
    expect(shouldReloadForChunkError(last, last + 5_000)).toBe(false)
  })

  it('allows a reload again once the window has elapsed', () => {
    const last = 1_000_000
    expect(shouldReloadForChunkError(last, last + CHUNK_RELOAD_WINDOW_MS)).toBe(true)
    expect(shouldReloadForChunkError(last, last + CHUNK_RELOAD_WINDOW_MS + 1)).toBe(true)
  })
})

describe('planChunkRecovery', () => {
  const NOW = 1_000_000
  const base = { isChunkError: true, online: true, lastReloadAt: null, now: NOW }

  it('leaves non-chunk errors alone, even offline', () => {
    // A real crash must still show its message — going offline must not hide
    // an unrelated bug behind a friendly connectivity screen.
    expect(planChunkRecovery({ ...base, isChunkError: false })).toBe('surface')
    expect(planChunkRecovery({ ...base, isChunkError: false, online: false })).toBe('surface')
  })

  it('reloads once for a first chunk error while online (the stale-deploy case)', () => {
    expect(planChunkRecovery(base)).toBe('reload')
  })

  it('never reloads while offline — a reload cannot fix a dead connection', () => {
    expect(planChunkRecovery({ ...base, online: false })).toBe('offline')
    // …not even when the loop guard would otherwise permit it.
    expect(planChunkRecovery({ ...base, online: false, lastReloadAt: null })).toBe('offline')
  })

  it('shows the weak-signal message when a reload already failed', () => {
    // Reloaded 5s ago and the chunk still won't load: reloading again would
    // just loop. navigator.onLine is true but the connection clearly isn't
    // usable (captive portal, exhausted data).
    expect(planChunkRecovery({ ...base, lastReloadAt: NOW - 5_000 })).toBe('connection')
  })

  it('is willing to reload again once the guard window has elapsed', () => {
    expect(
      planChunkRecovery({ ...base, lastReloadAt: NOW - CHUNK_RELOAD_WINDOW_MS - 1 }),
    ).toBe('reload')
  })

  it('prefers the offline message over the weak-signal one', () => {
    // Offline AND already reloaded — "you're offline" is the more actionable
    // of the two messages.
    expect(planChunkRecovery({ ...base, online: false, lastReloadAt: NOW - 5_000 })).toBe('offline')
  })

  it('honours a custom guard window', () => {
    expect(planChunkRecovery({ ...base, lastReloadAt: NOW - 50, windowMs: 10 })).toBe('reload')
    expect(planChunkRecovery({ ...base, lastReloadAt: NOW - 5, windowMs: 10 })).toBe('connection')
  })
})
