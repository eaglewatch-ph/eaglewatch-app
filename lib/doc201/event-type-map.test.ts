import { describe, expect, it, vi } from 'vitest'
import { getDoc201EventTypeMap, getDoc201RenewedEvents, getDoc201TypeMap } from './read'
import { DOC201_DOC_KEYS, DOC201_LESC_KEY } from './expiry'

vi.mock('@/lib/employees/user-names', () => ({ resolveUserNames: async () => new Map() }))

const TYPE_ROWS = [
  { id: 't-nbi', key: 'nbi_clearance' },
  { id: 't-lic', key: 'security_license' },
]

/** document_types reader: records the `.in` args, resolves to rows or an error. */
const typesClient = (result: { data?: unknown; error?: { message: string } | null }) => {
  const inArgs: unknown[][] = []
  const client = {
    from: () => ({
      select: () => ({
        in: (...a: unknown[]) => {
          inArgs.push(a)
          return Promise.resolve({ data: result.data ?? null, error: result.error ?? null })
        },
      }),
    }),
  }
  return { client, inArgs }
}

describe('getDoc201EventTypeMap', () => {
  it('reads the seven types plus security_license in ONE query and maps the licence to the lesc grid key', async () => {
    const { client, inArgs } = typesClient({ data: TYPE_ROWS })
    const map = await getDoc201EventTypeMap(client)
    expect(inArgs).toEqual([['key', [...DOC201_DOC_KEYS, 'security_license']]])
    expect(map.get('t-nbi')).toBe('nbi_clearance')
    expect(map.get('t-lic')).toBe(DOC201_LESC_KEY)
  })

  it('throws loudly on a read error, like getDoc201TypeMap', async () => {
    const { client } = typesClient({ error: { message: 'boom' } })
    await expect(getDoc201EventTypeMap(client)).rejects.toThrow('document_types read failed: boom')
  })

  it('leaves getDoc201TypeMap record-backed only (no security_license)', async () => {
    const { client, inArgs } = typesClient({ data: [TYPE_ROWS[0]] })
    await getDoc201TypeMap(client)
    expect(inArgs).toEqual([['key', DOC201_DOC_KEYS]])
  })
})

describe('getDoc201RenewedEvents', () => {
  const eventRow = (over: Record<string, unknown>) => ({
    employee_id: 'e-1', document_type_id: 't-lic', kind: 'renewed', old_expiry: '2026-01-01', new_expiry: '2028-01-01',
    created_at: '2026-11-02T02:00:00Z', submission_id: null, ...over,
  })
  const eventsClient = (rows: unknown[]) => {
    const q: Record<string, unknown> = {}
    for (const m of ['select', 'in', 'eq', 'gte']) q[m] = () => q
    q.then = (resolve: (v: unknown) => void) => resolve({ data: rows, error: null })
    return { from: () => q }
  }
  const eventMap = new Map<string, 'nbi_clearance' | 'lesc'>([['t-nbi', 'nbi_clearance'], ['t-lic', 'lesc']])

  it('keeps Security License renewals as lesc instead of dropping them', async () => {
    const out = await getDoc201RenewedEvents(
      eventsClient([
        eventRow({ document_type_id: 't-lic' }),
        eventRow({ document_type_id: 't-nbi', kind: 'manual_edit' }),
      ]),
      ['e-1'], eventMap, '2026-10-01T00:00:00Z',
    )
    expect(out.map((e) => [e.docKey, e.source])).toEqual([['lesc', 'import'], ['nbi_clearance', 'hand']])
  })

  it('still drops a genuinely unknown type (record-only map has no licence id)', async () => {
    const recordOnly = new Map<string, 'nbi_clearance'>([['t-nbi', 'nbi_clearance']])
    const out = await getDoc201RenewedEvents(eventsClient([eventRow({ document_type_id: 't-lic' })]), ['e-1'], recordOnly, '2026-10-01T00:00:00Z')
    expect(out).toEqual([])
  })
})
