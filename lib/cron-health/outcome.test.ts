import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { recordCronOutcome } from './outcome'
import { defineHeartbeatCron } from './registry'

const cron = defineHeartbeatCron({ key: 'test-job', label: 'Test job', schedule: '* * * * *' })

/** Minimal fake Supabase client for recordCronOutcome (read.test.ts style):
 *  select→eq→maybeSingle resolves the seeded app_settings row for that key;
 *  upsert captures its row-array argument for assertion. */
function fakeClient(rows: Record<string, string> = {}, opts: { upsertReject?: boolean } = {}) {
  const upserts: { key: string; value: string; updated_at: string }[][] = []
  const client = {
    from: () => ({
      select: () => ({
        eq: (_col: string, key: string) => ({
          maybeSingle: async () => ({ data: key in rows ? { value: rows[key] } : null, error: null }),
        }),
      }),
      upsert: async (payload: { key: string; value: string; updated_at: string }[]) => {
        if (opts.upsertReject) throw new Error('db down')
        upserts.push(payload)
        return { error: null }
      },
    }),
  } as unknown as SupabaseClient
  return { client, upserts }
}

/** The function writes ONE upsert per outcome; flatten it to key→value. */
function writtenMap(upserts: { key: string; value: string }[][]): Map<string, string> {
  expect(upserts).toHaveLength(1)
  return new Map(upserts[0].map((r) => [r.key, r.value]))
}

describe('recordCronOutcome', () => {
  it('ok run: resets the failure state, stamps duration, and SEEDS the baseline when none exists', async () => {
    const { client, upserts } = fakeClient()
    await recordCronOutcome(client, cron, { status: 'ok', error: null, durationMs: 850 })
    const map = writtenMap(upserts)
    expect(map.get(cron.statusKey)).toBe('ok')
    expect(map.get(cron.errorKey)).toBe('')
    expect(map.get(cron.failCountKey)).toBe('0')
    expect(new Date(map.get(cron.lastSuccessKey)!).toISOString()).toBe(map.get(cron.lastSuccessKey))
    expect(map.get(cron.durationKey)).toBe('850')
    expect(map.get(cron.durationBaselineKey)).toBe('850') // first observation seeds the EMA
  })

  it('ok run folds the duration into the EMA baseline (alpha 0.2)', async () => {
    const { client, upserts } = fakeClient({ [cron.durationBaselineKey]: '1000' })
    await recordCronOutcome(client, cron, { status: 'ok', error: null, durationMs: 2000 })
    const map = writtenMap(upserts)
    expect(map.get(cron.durationKey)).toBe('2000')
    expect(map.get(cron.durationBaselineKey)).toBe('1200') // 1000*0.8 + 2000*0.2
  })

  it('a slow run stamps its duration but is NOT folded into the baseline (poisoning guard)', async () => {
    const { client, upserts } = fakeClient({ [cron.durationBaselineKey]: '20000' })
    await recordCronOutcome(client, cron, { status: 'ok', error: null, durationMs: 300_000 })
    const map = writtenMap(upserts)
    expect(map.get(cron.durationKey)).toBe('300000')
    expect(map.has(cron.durationBaselineKey)).toBe(false)
  })

  it('a skipFold run stamps its duration but never folds the baseline, even when fast', async () => {
    const { client, upserts } = fakeClient({ [cron.durationBaselineKey]: '20000' })
    await recordCronOutcome(client, cron, { status: 'ok', error: null, durationMs: 90, skipFold: true })
    const map = writtenMap(upserts)
    expect(map.get(cron.durationKey)).toBe('90')
    expect(map.has(cron.durationBaselineKey)).toBe(false)
  })

  it('degraded run: counts as a success with the detail truncated to 500 chars in errorKey', async () => {
    const { client, upserts } = fakeClient()
    const detail = 'x'.repeat(600)
    await recordCronOutcome(client, cron, { status: 'degraded', error: detail, durationMs: 120 })
    const map = writtenMap(upserts)
    expect(map.get(cron.statusKey)).toBe('degraded')
    expect(map.get(cron.errorKey)).toBe('x'.repeat(500))
    expect(map.get(cron.failCountKey)).toBe('0')
    expect(new Date(map.get(cron.lastSuccessKey)!).toISOString()).toBe(map.get(cron.lastSuccessKey))
  })

  it('degraded + skipFold together: degraded status recorded AND no baseline fold', async () => {
    const { client, upserts } = fakeClient({ [cron.durationBaselineKey]: '1000' })
    await recordCronOutcome(client, cron, { status: 'degraded', error: 'partial', durationMs: 80, skipFold: true })
    const map = writtenMap(upserts)
    expect(map.get(cron.statusKey)).toBe('degraded')
    expect(map.get(cron.errorKey)).toBe('partial')
    expect(map.has(cron.durationBaselineKey)).toBe(false)
  })

  it('failed run: increments the fail counter, stamps duration, never touches the baseline', async () => {
    const { client, upserts } = fakeClient({ [cron.failCountKey]: '2', [cron.durationBaselineKey]: '1000' })
    await recordCronOutcome(client, cron, { status: 'failed', error: 'boom', durationMs: 450 })
    const map = writtenMap(upserts)
    expect(map.get(cron.statusKey)).toBe('failed')
    expect(map.get(cron.errorKey)).toBe('boom')
    expect(map.get(cron.failCountKey)).toBe('3')
    expect(map.get(cron.durationKey)).toBe('450')
    expect(map.has(cron.durationBaselineKey)).toBe(false)
    expect(map.has(cron.lastSuccessKey)).toBe(false)
  })

  it('never throws: a rejecting upsert resolves void (best-effort contract)', async () => {
    const { client } = fakeClient({}, { upsertReject: true })
    await expect(
      recordCronOutcome(client, cron, { status: 'ok', error: null, durationMs: 10 }),
    ).resolves.toBeUndefined()
  })
})
