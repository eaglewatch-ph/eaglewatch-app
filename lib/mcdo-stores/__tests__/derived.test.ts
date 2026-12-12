import { describe, it, expect, vi, afterEach } from 'vitest'
import { resolveDerivedForDetachments, SA_UNKNOWN } from '../derived'

const uuids = (n: number, p = 'd') => Array.from({ length: n }, (_, i) => `${p}-${i + 1}`)

/** Stub: `detachments` and `detachment_supervisors` reads, the supervisors table failing for any chunk containing `failOn`. */
function stub(opts: { failSupervisorsOn?: string; failDetachmentsOn?: string } = {}) {
  return {
    from: (table: string) => ({
      select: () => ({
        in: async (_col: string, chunk: string[]) => {
          if (table === 'detachments') {
            if (opts.failDetachmentsOn && chunk.includes(opts.failDetachmentsOn)) return { data: null, error: { code: 'XX000' } }
            return { data: chunk.map((id) => ({ id, name: `Det ${id}`, sa_name_raw: null })), error: null }
          }
          if (opts.failSupervisorsOn && chunk.includes(opts.failSupervisorsOn)) return { data: null, error: { code: 'XX000' } }
          return { data: chunk.map((id) => ({ detachment_id: id, employees: { full_name: `SA of ${id}` } })), error: null }
        },
      }),
    }),
  }
}

describe('resolveDerivedForDetachments', () => {
  afterEach(() => vi.restoreAllMocks())

  it('resolves names for every chunk when all reads work', async () => {
    const ids = uuids(120)
    const out = await resolveDerivedForDetachments(stub(), ids)
    expect(out.size).toBe(120)
    expect(out.get('d-120')).toEqual({ detachment_name: 'Det d-120', sa_name: 'SA of d-120' })
  })

  it('shows "Unknown" for the detachments of a failed supervisors chunk only, and logs a constant message with ids/enums only', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const out = await resolveDerivedForDetachments(stub({ failSupervisorsOn: 'd-60' }), uuids(120))
    // chunk 2 is d-51..d-100
    expect(out.get('d-60')!.sa_name).toBe(SA_UNKNOWN)
    expect(out.get('d-51')!.sa_name).toBe(SA_UNKNOWN)
    expect(out.get('d-100')!.sa_name).toBe(SA_UNKNOWN)
    expect(out.get('d-50')!.sa_name).toBe('SA of d-50')
    expect(out.get('d-101')!.sa_name).toBe('SA of d-101')
    expect(out.get('d-60')!.detachment_name).toBe('Det d-60') // the name read worked
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenCalledWith('[mcdo-derived] chunk read failed', { kind: 'supervisors', count: 50, code: 'XX000' })
  })

  it('a failed detachments chunk marks its SA unknown too (the sa_name_raw fallback was not read) and leaves the name empty', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const out = await resolveDerivedForDetachments(stub({ failDetachmentsOn: 'd-3' }), uuids(10))
    expect(out.get('d-3')).toEqual({ detachment_name: null, sa_name: SA_UNKNOWN })
  })
})
