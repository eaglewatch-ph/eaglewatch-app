import { describe, expect, it } from 'vitest'
import { APPLY_REFUSAL_CODES, APPLY_REFUSAL_TEXT, isDiffHash, parseApplyOutcome } from '../apply'

const D1 = '11111111-1111-4111-8111-111111111111'
const D2 = '22222222-2222-4222-8222-222222222222'
const E1 = '33333333-3333-4333-8333-333333333333'
const E2 = '44444444-4444-4444-8444-444444444444'
const HASH = 'd41d8cd98f00b204e9800998ecf8427e'

const dryRun = {
  ok: true,
  dry_run: true,
  diff_hash: HASH,
  changes: [
    { detachment_id: D1, store_name: 'Store One', store_code: 'S1', from_employee_id: E1, from_name: 'Ana Test', to_employee_id: E2, to_name: 'Ben Test' },
    { detachment_id: D2, store_name: 'Store Two', store_code: null, from_employee_id: null, from_name: null, to_employee_id: E2, to_name: 'Ben Test' },
  ],
  already_in_place: [{ detachment_id: D2, store_name: 'Store Two', store_code: 'S2' }],
}

describe('parseApplyOutcome', () => {
  it('reads a dry-run diff', () => {
    const out = parseApplyOutcome(dryRun)
    expect(out).toEqual({
      kind: 'preview',
      diffHash: HASH,
      changes: [
        { detachmentId: D1, storeName: 'Store One', storeCode: 'S1', fromEmployeeId: E1, fromName: 'Ana Test', toEmployeeId: E2, toName: 'Ben Test' },
        { detachmentId: D2, storeName: 'Store Two', storeCode: null, fromEmployeeId: null, fromName: null, toEmployeeId: E2, toName: 'Ben Test' },
      ],
      alreadyInPlace: [{ detachmentId: D2, storeName: 'Store Two', storeCode: 'S2' }],
    })
  })

  it('reads refusals with their codes and conflict ids', () => {
    const out = parseApplyOutcome({
      ok: false,
      reason: 'refused',
      refusals: [
        { detachment_id: D1, store_name: 'Store One', store_code: 'S1', code: 'conflict', current_employee_ids: [E1, 'junk'], base_employee_ids: [] },
        { detachment_id: D2, store_name: 'Store Two', store_code: null, code: 'unresolved' },
      ],
    })
    expect(out).toEqual({
      kind: 'refused',
      refusals: [
        { detachmentId: D1, storeName: 'Store One', storeCode: 'S1', code: 'conflict', currentEmployeeIds: [E1], baseEmployeeIds: [] },
        { detachmentId: D2, storeName: 'Store Two', storeCode: null, code: 'unresolved', currentEmployeeIds: [], baseEmployeeIds: [] },
      ],
    })
  })

  it('has fixed text for every refusal code', () => {
    for (const code of APPLY_REFUSAL_CODES) expect(APPLY_REFUSAL_TEXT[code]).toMatch(/\S/)
  })

  it.each([
    [{ ok: false, reason: 'busy' }, 'busy'],
    [{ ok: false, reason: 'discarded' }, 'discarded'],
    [{ ok: false, reason: 'not_found' }, 'not_found'],
  ])('reads %j', (raw, kind) => {
    expect(parseApplyOutcome(raw)).toEqual({ kind })
  })

  it('reads diff_changed with the new hash, and rejects a bad hash', () => {
    expect(parseApplyOutcome({ ok: false, reason: 'diff_changed', diff_hash: HASH })).toEqual({ kind: 'diff_changed', diffHash: HASH })
    expect(parseApplyOutcome({ ok: false, reason: 'diff_changed', diff_hash: 'x' })).toBeNull()
  })

  it('reads a fresh apply and an idempotent repeat', () => {
    const result = { stores_changed: 2, stores_already_in_place: 1, diff_hash: HASH }
    expect(parseApplyOutcome({ ok: true, dry_run: false, status: 'applied', result })).toEqual({
      kind: 'applied',
      alreadyApplied: false,
      result: { storesChanged: 2, storesAlreadyInPlace: 1, diffHash: HASH },
    })
    expect(parseApplyOutcome({ ok: true, status: 'already_applied', result })).toMatchObject({ kind: 'applied', alreadyApplied: true })
    expect(parseApplyOutcome({ ok: true, dry_run: false, status: 'applied', result: { ...result, stores_changed: 0 } })).toMatchObject({
      result: { storesChanged: 0 },
    })
  })

  it.each([
    ['null', null],
    ['a string', 'ok'],
    ['an array', []],
    ['no ok flag', { dry_run: true }],
    ['an unknown refusal reason', { ok: false, reason: 'weird' }],
    ['an empty refusal list', { ok: false, reason: 'refused', refusals: [] }],
    ['an unknown refusal code', { ok: false, reason: 'refused', refusals: [{ detachment_id: D1, code: 'nope' }] }],
    ['a change with a bad target id', { ...dryRun, changes: [{ ...dryRun.changes[0], to_employee_id: 'x' }] }],
    ['a half-malformed change list', { ...dryRun, changes: [dryRun.changes[0], { store_name: 'no id' }] }],
    ['a dry run without a hash', { ...dryRun, diff_hash: undefined }],
    ['an ok answer that is neither a dry run nor applied', { ok: true }],
    ['applied with negative counts', { ok: true, status: 'applied', result: { stores_changed: -1, stores_already_in_place: 0, diff_hash: HASH } }],
    ['applied without a result', { ok: true, status: 'applied' }],
  ])('rejects %s', (_n, raw) => {
    expect(parseApplyOutcome(raw)).toBeNull()
  })

  it('does not carry unknown fields through', () => {
    const out = parseApplyOutcome({ ...dryRun, secret: 'x', changes: [{ ...dryRun.changes[0], note: 'x' }] })
    expect(JSON.stringify(out)).not.toContain('secret')
    expect(JSON.stringify(out)).not.toContain('"note"')
  })
})

describe('isDiffHash', () => {
  it('accepts hex hashes only', () => {
    expect(isDiffHash(HASH)).toBe(true)
    expect(isDiffHash('')).toBe(false)
    expect(isDiffHash('not a hash!')).toBe(false)
    expect(isDiffHash(12)).toBe(false)
  })
})
