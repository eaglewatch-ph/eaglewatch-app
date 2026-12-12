import { describe, expect, it } from 'vitest'
import { renewedCopyText, renewedCopyTone, renewedCurrentScanNote, type RenewedCopyTextFields } from '../renewed-copy-text'
import { hasHardCopy, renewedCopyMatches, renewedCopyRank } from '../renewed-sort'

const f = (over: Partial<RenewedCopyTextFields> = {}): RenewedCopyTextFields => ({
  hard_receipt_id: null, hard_received_on: null, possession: 'with_guard', collected_by_name: null, deadline: 'none', due_date: null, ...over,
})

describe('renewedCopyText (one plain-text state, in precedence order)', () => {
  it('Received <date> (a receipt, or the paper is with HR); bare "Received" without a date', () => {
    expect(renewedCopyText(f({ hard_receipt_id: 4, hard_received_on: '2026-11-04', possession: 'with_hr' }))).toBe('Received Nov 4')
    expect(renewedCopyText(f({ possession: 'with_hr' }))).toBe('Received')
  })
  it('Received beats a past due date', () => {
    expect(renewedCopyText(f({ hard_receipt_id: 4, hard_received_on: '2026-11-04', deadline: 'overdue', due_date: '2026-11-01' }))).toBe('Received Nov 4')
  })
  it('With <supervisor>, plus " · due <date>" while a hand-over date is open', () => {
    expect(renewedCopyText(f({ possession: 'with_supervisor', collected_by_name: ' Ana ' }))).toBe('With Ana')
    expect(renewedCopyText(f({ possession: 'with_supervisor', collected_by_name: 'Ana', deadline: 'due', due_date: '2026-11-12' }))).toBe('With Ana · due Nov 12')
    expect(renewedCopyText(f({ possession: 'with_supervisor' }))).toBe('With supervisor')
  })
  it('With <supervisor> · past due date when late', () => {
    expect(renewedCopyText(f({ possession: 'with_supervisor', collected_by_name: 'Ana', deadline: 'overdue', due_date: '2026-11-01' }))).toBe('With Ana · past due date')
  })
  it('Past due date (<date>) for a late date with nobody holding the paper', () => {
    expect(renewedCopyText(f({ deadline: 'overdue', due_date: '2026-11-01' }))).toBe('Past due date (Nov 1)')
    expect(renewedCopyText(f({ deadline: 'overdue' }))).toBe('Past due date')
  })
  it('Due <date> while a date is set and not yet late', () => {
    expect(renewedCopyText(f({ deadline: 'due', due_date: '2026-11-12' }))).toBe('Due Nov 12')
  })
  it('No hard copy when nothing is received, held or due', () => {
    expect(renewedCopyText(f())).toBe('No hard copy')
    expect(renewedCopyText(f({ deadline: 'due' }))).toBe('No hard copy')
  })
  it('never says "promise"', () => {
    const all = [f(), f({ deadline: 'overdue', due_date: '2026-11-01' }), f({ deadline: 'due', due_date: '2026-11-12' }), f({ possession: 'with_supervisor', deadline: 'overdue' })]
    for (const r of all) expect(renewedCopyText(r)).not.toMatch(/promise/i)
  })
  it('tones: ok when with HR, red when late, amber otherwise', () => {
    expect(renewedCopyTone(f({ possession: 'with_hr' }))).toBe('ok')
    expect(renewedCopyTone(f({ deadline: 'overdue' }))).toBe('bad')
    expect(renewedCopyTone(f())).toBe('warn')
  })
})

describe('renewedCurrentScanNote', () => {
  it.each([['old', 'Current scan: old'], ['unverified', 'Current scan: unverified'], ['none', 'No current scan']])('%s -> %s', (soft_state, text) => {
    expect(renewedCurrentScanNote({ soft_state } as never)).toBe(text)
  })
  it('current, pending and no information say nothing', () => {
    expect(renewedCurrentScanNote({ soft_state: 'current' })).toBeNull()
    expect(renewedCurrentScanNote({ soft_state: 'pending' })).toBeNull()
    expect(renewedCurrentScanNote(null)).toBeNull()
    expect(renewedCurrentScanNote(undefined)).toBeNull()
  })
})

// One predicate (hasHardCopy) behind the chip, the sort rank and the cell text: they can never disagree about a row.
describe('hasHardCopy — chip, rank and cell text agree', () => {
  const sort = (over: { hard_receipt_id: number | null; possession: string }) => ({ soft_state: 'current', deadline: 'none', ...over })

  type Fields = Pick<RenewedCopyTextFields, 'hard_receipt_id' | 'possession'>
  it.each<[string, Fields, boolean]>([
    ['a receipt id with the paper still marked with the guard', { hard_receipt_id: 4, possession: 'with_guard' }, true],
    ['possession with HR but no receipt id', { hard_receipt_id: null, possession: 'with_hr' }, true],
    ['neither', { hard_receipt_id: null, possession: 'with_guard' }, false],
    ['a supervisor holding it', { hard_receipt_id: null, possession: 'with_supervisor' }, false],
  ])('%s', (_name, fields, expected) => {
    expect(hasHardCopy(fields)).toBe(expected)
    expect(renewedCopyMatches(sort(fields), 'hard_missing')).toBe(!expected)
    expect(renewedCopyTone(f({ ...fields }))).toBe(expected ? 'ok' : 'warn')
    expect(renewedCopyText(f({ ...fields })).startsWith('Received')).toBe(expected)
    expect(renewedCopyRank(sort(fields)) >= 30).toBe(expected)
  })
})
