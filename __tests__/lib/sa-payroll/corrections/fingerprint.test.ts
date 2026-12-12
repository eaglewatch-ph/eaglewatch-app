import { describe, it, expect } from 'vitest'
import golden from '../../../fixtures/sa-corrections/golden.json'
import { soundoffFingerprint } from '@/lib/sa-payroll/corrections/fingerprint'

const r = (id: string, at: string, type = 'start', over: object = {}) => ({ id, submitted_at: at, type, status: 'on_duty', deleted_at: null, ...over })

describe('soundoffFingerprint', () => {
  for (const c of golden.fingerprint) it(`golden: ${c.name}`, () => expect(soundoffFingerprint(c.rows)).toBe(c.expected))

  it('the golden file covers the empty set, ordering, microseconds and a soft-deleted row', () => {
    expect(golden.fingerprint.length).toBeGreaterThanOrEqual(5)
    expect(golden.fingerprint[0].expected).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  })
  it('input order never matters', () => {
    const a = r('a', '2026-05-06T00:00:00Z'), b = r('b', '2026-05-06T01:00:00Z', 'end')
    expect(soundoffFingerprint([a, b])).toBe(soundoffFingerprint([b, a]))
  })
  it('a soft-deleted row changes the hash (rows are hashed with their deleted flag)', () => {
    const live = r('a', '2026-05-06T00:00:00Z')
    expect(soundoffFingerprint([live])).not.toBe(soundoffFingerprint([{ ...live, deleted_at: '2026-05-07T00:00:00Z' }]))
  })
  it('sub-millisecond differences do not matter, millisecond ones do; the offset spelling does not matter', () => {
    const base = soundoffFingerprint([r('a', '2026-05-06T00:10:00.123Z')])
    expect(soundoffFingerprint([r('a', '2026-05-06T00:10:00.123999+00:00')])).toBe(base)
    expect(soundoffFingerprint([r('a', '2026-05-06T08:10:00.123+08:00')])).toBe(base)
    expect(soundoffFingerprint([r('a', '2026-05-06T00:10:00.124Z')])).not.toBe(base)
  })
  it('type, status and id each move the hash; the deleted_at VALUE does not (only whether it is set)', () => {
    const base = soundoffFingerprint([r('a', '2026-05-06T00:00:00Z')])
    expect(soundoffFingerprint([r('a', '2026-05-06T00:00:00Z', 'end')])).not.toBe(base)
    expect(soundoffFingerprint([r('a', '2026-05-06T00:00:00Z', 'start', { status: 'day_off' })])).not.toBe(base)
    expect(soundoffFingerprint([r('b', '2026-05-06T00:00:00Z')])).not.toBe(base)
    expect(soundoffFingerprint([r('a', '2026-05-06T00:00:00Z', 'start', { deleted_at: '2026-05-07T00:00:00Z' })]))
      .toBe(soundoffFingerprint([r('a', '2026-05-06T00:00:00Z', 'start', { deleted_at: '2026-06-01T00:00:00Z' })]))
  })
  it('a null status hashes like an empty one', () => {
    expect(soundoffFingerprint([r('a', '2026-05-06T00:00:00Z', 'start', { status: null })]))
      .toBe(soundoffFingerprint([r('a', '2026-05-06T00:00:00Z', 'start', { status: '' })]))
  })
})
