import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  decodeByteaHex, formatCursor, loadDigestAttachment, loadPastDigests, mineScopes, parseCursor, previewScopes, resolvePreviewScope, scopeLabel,
} from './past-digests'
import { fakeSb } from './__tests__/digest-fake-sb'

const WEEKS = 'deployment_stat_digest_weeks'
const row = (week_start: string, scope: string, extra: Record<string, unknown> = {}) => ({
  week_start, scope, built_at: '2026-11-09T00:30:00Z', subject: `S ${week_start} ${scope}`, html: '<p>x</p>', provisional: false,
  covered_through: week_start, attachment: null, ...extra,
})
const access = (p: Partial<{ isSuperAdmin: boolean; isDepartmentManager: boolean; managerClassifications: string[] }>) =>
  ({ isSuperAdmin: false, isDepartmentManager: false, managerClassifications: [], ...p }) as never

afterEach(() => vi.restoreAllMocks())

describe('loadPastDigests', () => {
  it('orders week desc then scope asc (unique), asks for limit+1 and pages with a keyset cursor', async () => {
    const data = [row('2026-11-09', 'hr'), row('2026-11-09', 'owner'), row('2026-11-02', 'hr')]
    const { sb, calls } = fakeSb({ [WEEKS]: { data, error: null } })
    const res = await loadPastDigests(sb as never, { scopes: null, limit: 2 })
    expect(calls.filter((c) => c.op === 'order').map((c) => c.args)).toEqual([
      ['week_start', { ascending: false }], ['scope', { ascending: true }],
    ])
    expect(calls.find((c) => c.op === 'limit')?.args).toEqual([3])
    if (!('rows' in res)) throw new Error('expected rows')
    expect(res.rows.map((r) => [r.weekStart, r.scope])).toEqual([['2026-11-09', 'hr'], ['2026-11-09', 'owner']])
    expect(res.next).toEqual({ weekStart: '2026-11-09', scope: 'owner' })
  })

  it('the before cursor becomes (week < w) OR (week = w AND scope > s); the last page has no next', async () => {
    const { sb, calls } = fakeSb({ [WEEKS]: { data: [row('2026-11-02', 'hr')], error: null } })
    const res = await loadPastDigests(sb as never, { scopes: ['hr'], before: { weekStart: '2026-11-09', scope: 'owner' }, limit: 20 })
    expect(calls.find((c) => c.op === 'or')?.args).toEqual(['week_start.lt.2026-11-09,and(week_start.eq.2026-11-09,scope.gt.owner)'])
    expect(calls.find((c) => c.op === 'in')?.args).toEqual(['scope', ['hr']])
    expect('rows' in res && res.next).toBeNull()
  })

  it('maps the row: hasAttachment only for a stored "attached" week', async () => {
    const { sb } = fakeSb({ [WEEKS]: { data: [row('2026-11-02', 'owner', { attachment: 'attached' }), row('2026-10-26', 'owner', { attachment: 'failed' })], error: null } })
    const res = await loadPastDigests(sb as never, { scopes: null })
    if (!('rows' in res)) throw new Error('expected rows')
    expect(res.rows.map((r) => r.hasAttachment)).toEqual([true, false])
    expect(res.rows[0]).toMatchObject({ weekStart: '2026-11-02', subject: 'S 2026-11-02 owner', coveredThrough: '2026-11-02', provisional: false })
  })

  it.each(['PGRST205', '42P01'])('a missing table (%s) is {missing} and logs nothing', async (code) => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { sb } = fakeSb({ [WEEKS]: { data: null, error: { code, message: 'relation does not exist' } } })
    expect(await loadPastDigests(sb as never, { scopes: null })).toEqual({ missing: true })
    expect(err).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  })

  it('any other read error is {error:"read"} with a constant error log', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { sb } = fakeSb({ [WEEKS]: { data: null, error: { code: '42501', message: 'secret detail' } } })
    expect(await loadPastDigests(sb as never, { scopes: null })).toEqual({ error: 'read' })
    expect(err).toHaveBeenCalledWith('[stats-digest] past digests read failed')
  })

  it('no scopes at all reads nothing', async () => {
    const { sb, calls } = fakeSb({})
    expect(await loadPastDigests(sb as never, { scopes: [] })).toEqual({ rows: [], next: null })
    expect(calls).toHaveLength(0)
  })
})

describe('cursor', () => {
  it('round-trips and rejects junk', () => {
    expect(parseCursor(formatCursor({ weekStart: '2026-11-09', scope: 'hr' }))).toEqual({ weekStart: '2026-11-09', scope: 'hr' })
    for (const bad of [undefined, '', 'nope', '2026-11-09', '2026-11-09:bogus', '2026-13-45:hr', '2026-11-09:hr:x']) expect(parseCursor(bad)).toBeNull()
  })
})

describe('decodeByteaHex', () => {
  it('decodes the PostgREST \\x hex string to bytes', () => {
    const out = decodeByteaHex('\\x255044462d')
    expect(out?.toString('latin1')).toBe('%PDF-')
  })
  it('null for null, a non-string, a missing prefix, odd length or non-hex', () => {
    for (const bad of [null, undefined, 5, '255044', '\\x2550446', '\\xzz', '']) expect(decodeByteaHex(bad)).toBeNull()
  })
  it('an empty bytea (\\x) is not a usable PDF', () => {
    expect(decodeByteaHex('\\x')).toBeNull()
  })
})

describe('loadDigestAttachment', () => {
  const att = (extra: Record<string, unknown> = {}) => ({ status: 'attached', filename: 'deployment-statistics-2026-10.pdf', pdf: '\\x255044462d', ...extra })

  it('the week row says attached and the attachments row holds the bytes → filename + decoded bytes', async () => {
    const { sb } = fakeSb({ [WEEKS]: { data: { attachment: 'attached' }, error: null }, deployment_stat_digest_attachments: { data: att(), error: null } })
    const res = await loadDigestAttachment(sb as never, '2026-11-02', 'owner')
    if (!('bytes' in res)) throw new Error('expected bytes')
    expect(res.filename).toBe('deployment-statistics-2026-10.pdf')
    expect(res.bytes.toString('latin1')).toBe('%PDF-')
  })

  it('missing when the week has no attachment, the decision failed, or the row is absent (no second read for the first two)', async () => {
    for (const weeks of [null, { attachment: null }, { attachment: 'failed' }]) {
      const { sb, calls } = fakeSb({ [WEEKS]: { data: weeks, error: null } })
      expect(await loadDigestAttachment(sb as never, '2026-11-02', 'owner')).toEqual({ missing: true })
      expect(calls.some((c) => c.table === 'deployment_stat_digest_attachments')).toBe(false)
    }
    const { sb } = fakeSb({ [WEEKS]: { data: { attachment: 'attached' }, error: null }, deployment_stat_digest_attachments: { data: null, error: null } })
    expect(await loadDigestAttachment(sb as never, '2026-11-02', 'owner')).toEqual({ missing: true })
  })

  it('a failed decision row or undecodable bytes is missing', async () => {
    for (const a of [att({ status: 'failed' }), att({ pdf: null }), att({ pdf: 'garbage' })]) {
      const { sb } = fakeSb({ [WEEKS]: { data: { attachment: 'attached' }, error: null }, deployment_stat_digest_attachments: { data: a, error: null } })
      expect(await loadDigestAttachment(sb as never, '2026-11-02', 'owner')).toEqual({ missing: true })
    }
  })

  it.each(['PGRST205', '42P01'])('a missing table (%s) is missing and logs nothing', async (code) => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { sb } = fakeSb({ [WEEKS]: { data: null, error: { code, message: 'x' } } })
    expect(await loadDigestAttachment(sb as never, '2026-11-02', 'owner')).toEqual({ missing: true })
    expect(err).not.toHaveBeenCalled()
  })

  it('another read error is {error:"read"}, logged constantly', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { sb } = fakeSb({ [WEEKS]: { data: { attachment: 'attached' }, error: null }, deployment_stat_digest_attachments: { data: null, error: { code: '57014', message: 'boom' } } })
    expect(await loadDigestAttachment(sb as never, '2026-11-02', 'owner')).toEqual({ error: 'read' })
    expect(err).toHaveBeenCalledWith('[stats-digest] attachment read failed')
  })
})

describe('scopes', () => {
  it('"Mine": a super admin = owner only (even when also a manager); a manager = their departments; others = none', () => {
    expect(mineScopes(access({ isSuperAdmin: true }))).toEqual(['owner'])
    expect(mineScopes(access({ isSuperAdmin: true, isDepartmentManager: true, managerClassifications: ['hr'] }))).toEqual(['owner'])
    expect(mineScopes(access({ isDepartmentManager: true, managerClassifications: ['hr', 'accounting', 'medical'] }))).toEqual(['hr', 'accounting'])
    expect(mineScopes(access({}))).toEqual([])
  })

  it('preview scopes: super admin any of the six, manager only theirs, others none', () => {
    expect(previewScopes(access({ isSuperAdmin: true }))).toEqual(['owner', 'deployment', 'discipline', 'hr', 'accounting', 'operations'])
    expect(previewScopes(access({ isDepartmentManager: true, managerClassifications: ['hr'] }))).toEqual(['hr'])
    expect(previewScopes(access({}))).toEqual([])
  })

  it('resolvePreviewScope refuses a scope the viewer may not preview, and junk', () => {
    const mgr = access({ isDepartmentManager: true, managerClassifications: ['hr'] })
    expect(resolvePreviewScope('hr', mgr)).toBe('hr')
    expect(resolvePreviewScope('owner', mgr)).toBeNull()
    expect(resolvePreviewScope('accounting', mgr)).toBeNull()
    expect(resolvePreviewScope('__proto__', access({ isSuperAdmin: true }))).toBeNull()
    expect(resolvePreviewScope(undefined, mgr)).toBeNull()
    expect(resolvePreviewScope('owner', access({ isSuperAdmin: true }))).toBe('owner')
  })

  it('labels', () => {
    expect(scopeLabel('owner')).toBe('Owner (all departments)')
    expect(scopeLabel('hr')).toBe('HR')
  })
})
