import { describe, it, expect } from 'vitest'
import { parseRequestInput } from '@/lib/sa-payroll/corrections/request-input'
import { CORRECTION_KINDS } from '@/lib/sa-payroll/corrections/types'

const ok = (o: Partial<{ kind: unknown; proposedLocal: unknown; reason: unknown }> = {}) =>
  parseRequestInput({ kind: 'add_end', proposedLocal: '2026-05-05T19:00', reason: 'I forgot', ...o })

describe('parseRequestInput', () => {
  it('converts the Manila wall-clock to UTC: 2026-05-05T19:00 -> 11:00Z (8h behind)', () => {
    expect(ok()).toEqual({ ok: true, kind: 'add_end', proposedAt: '2026-05-05T11:00:00.000Z', reason: 'I forgot' })
  })

  it('an unknown kind is an error', () => {
    expect(ok({ kind: 'delete_everything' })).toMatchObject({ ok: false })
    expect(ok({ kind: undefined })).toMatchObject({ ok: false })
  })

  it.each([['blank', ''], ['whitespace', '   \n '], ['501 chars', 'x'.repeat(501)]])('reason %s is an error', (_n, reason) => {
    expect(ok({ reason })).toMatchObject({ ok: false })
  })

  it('a 500-char reason is fine and is trimmed', () => {
    const r = ok({ reason: `  ${'x'.repeat(500)}  ` })
    expect(r).toMatchObject({ ok: true })
    expect(r.ok && r.reason).toBe('x'.repeat(500))
  })

  it.each(['correct_time', 'add_end', 'add_start'])('%s needs a YYYY-MM-DDTHH:mm time', (kind) => {
    expect(ok({ kind, proposedLocal: null })).toMatchObject({ ok: false })
    expect(ok({ kind, proposedLocal: '' })).toMatchObject({ ok: false })
    expect(ok({ kind, proposedLocal: '2026-05-05 19:00' })).toMatchObject({ ok: false })
    expect(ok({ kind, proposedLocal: '2026-05-05T19:00:00' })).toMatchObject({ ok: false })
    expect(ok({ kind, proposedLocal: '2026-13-45T19:00' })).toMatchObject({ ok: false })
    expect(ok({ kind })).toMatchObject({ ok: true, kind })
  })

  it.each(['mark_day_off', 'trash'])('%s takes no time: null is ok, a value is an error', (kind) => {
    expect(ok({ kind, proposedLocal: null })).toEqual({ ok: true, kind, proposedAt: null, reason: 'I forgot' })
    expect(ok({ kind, proposedLocal: '2026-05-05T19:00' })).toMatchObject({ ok: false })
    expect(ok({ kind, proposedLocal: '' })).toMatchObject({ ok: false })
  })

  it('every known kind parses with the right shape', () => {
    for (const kind of CORRECTION_KINDS) {
      const timed = ['correct_time', 'add_end', 'add_start'].includes(kind)
      expect(ok({ kind, proposedLocal: timed ? '2026-05-05T19:00' : null })).toMatchObject({ ok: true })
    }
  })

  it('non-string inputs are errors, never a throw', () => {
    expect(() => ok({ reason: 42 })).not.toThrow()
    expect(ok({ reason: 42 })).toMatchObject({ ok: false })
    expect(ok({ reason: { a: 1 } })).toMatchObject({ ok: false })
    expect(ok({ proposedLocal: 7 })).toMatchObject({ ok: false })
    expect(ok({ proposedLocal: {} })).toMatchObject({ ok: false })
    expect(ok({ kind: 5 })).toMatchObject({ ok: false })
    expect(parseRequestInput(null as never)).toMatchObject({ ok: false })
    expect(parseRequestInput(undefined as never)).toMatchObject({ ok: false })
  })

  it('error text is a fixed string, never echoes the input', () => {
    const r = ok({ kind: 'SECRET-KIND' })
    expect(r.ok === false && r.error).not.toMatch(/SECRET/)
  })
})
