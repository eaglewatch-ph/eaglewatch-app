// lib/notifications/email-log.test.ts
import { describe, it, expect, vi } from 'vitest'

let readFails = false
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => ({
      select: () => {
        const chain: Record<string, unknown> = {}
        const self = () => chain
        chain.eq = self; chain.gte = self; chain.not = self; chain.in = self; chain.order = self
        chain.range = async () => (readFails ? { data: null, error: { message: 'boom' }, status: 500 } : { data: [], error: null, status: 200 })
        return chain
      },
    }),
  }),
}))

import { classifySuppressReason, getSentByKind, tallyByKind } from './email-log'

describe('classifySuppressReason', () => {
  it('maps the paused error message to "paused"', () => {
    expect(classifySuppressReason('Email paused (master switch)')).toBe('paused')
  })
  it('returns null for a non-suppress error (real failure)', () => {
    expect(classifySuppressReason('Resend 401: bad key')).toBeNull()
  })
  it('returns null for undefined', () => {
    expect(classifySuppressReason(undefined)).toBeNull()
  })
})

describe('classifySuppressReason daily reserve', () => {
  it('maps the held-for-daily-limit error to "daily_reserve"', () => {
    expect(classifySuppressReason('Email held: daily limit reserved for important email')).toBe('daily_reserve')
  })
})

describe('tallyByKind', () => {
  it('counts per source:kind (the Settings row key), skips rows without a kind, keys a null source as empty', () => {
    const m = tallyByKind([
      { source: 'personal', kind: 'a' }, { source: 'personal', kind: 'a' }, { source: 'admin', kind: 'a' },
      { source: null, kind: 'b' }, { source: 'admin', kind: null },
    ])
    expect(Object.fromEntries(m)).toEqual({ 'personal:a': 2, 'admin:a': 1, ':b': 1 })
  })
})

describe('getSentByKind', () => {
  it('a failed read is null (the page shows no count), a successful empty read is an empty map (a real zero)', async () => {
    readFails = true
    expect(await getSentByKind()).toBeNull()
    readFails = false
    expect((await getSentByKind())?.size).toBe(0)
  })
})
