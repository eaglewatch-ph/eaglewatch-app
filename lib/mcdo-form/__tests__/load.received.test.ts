// receivedSends: the cron honours ready_at; only an explicit, id-limited kick may skip it. Synthetic data only.
import { describe, expect, it } from 'vitest'
import { createLoader } from '../load'

type Op = [string, ...unknown[]]

/** A recording stand-in for a PostgREST builder: every call is logged, awaiting it yields `rows`. */
function fakeClient(rows: Array<Record<string, unknown>>) {
  const ops: Op[] = []
  const builder: any = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop === 'then') return (resolve: (v: unknown) => void) => resolve({ data: rows, error: null, status: 200 })
        return (...args: unknown[]) => {
          ops.push([prop, ...args])
          return builder
        }
      },
    },
  )
  return { client: { from: () => builder }, ops }
}

const NOW = '2026-11-12T02:00:00Z'
const hasReadyAtFilter = (ops: Op[]) => ops.some((o) => o[0] === 'lte' && o[1] === 'ready_at')

describe('createLoader().receivedSends', () => {
  it('cron path (no ids): only rows past ready_at', async () => {
    const { client, ops } = fakeClient([])
    await createLoader(client).receivedSends({ limit: 10, nowIso: NOW })
    expect(hasReadyAtFilter(ops)).toBe(true)
  })

  it('ids without ignoreReadyAt still wait for ready_at', async () => {
    const { client, ops } = fakeClient([])
    await createLoader(client).receivedSends({ limit: 10, uirIds: ['u1'], nowIso: NOW })
    expect(hasReadyAtFilter(ops)).toBe(true)
  })

  it('ids with ignoreReadyAt skip the ready_at condition but stay limited to those ids and to received rows', async () => {
    const { client, ops } = fakeClient([])
    await createLoader(client).receivedSends({ limit: 10, uirIds: ['u1'], nowIso: NOW, ignoreReadyAt: true })
    expect(hasReadyAtFilter(ops)).toBe(false)
    expect(ops).toContainEqual(['eq', 'state', 'received'])
    expect(ops).toContainEqual(['in', 'uir_id', ['u1']])
  })

  it('ignoreReadyAt without ids is ignored (the cron can never skip the window)', async () => {
    const { client, ops } = fakeClient([])
    await createLoader(client).receivedSends({ limit: 10, nowIso: NOW, ignoreReadyAt: true })
    expect(hasReadyAtFilter(ops)).toBe(true)
  })
})
