import { describe, it, expect } from 'vitest'
import {
  integrateGuardMovement,
  deriveCoveringFromAbsence,
  type ExtensionRow,
  type CoveringMovement,
  type AbsenceMovementRow,
} from '@/lib/extensions/integrate-guard-movement'

describe('integrateGuardMovement', () => {
  it('returns empty map for empty inputs', () => {
    const result = integrateGuardMovement([], [])
    expect(result.size).toBe(0)
  })

  it('links a single extension to a single covering movement', () => {
    const ext: ExtensionRow = { id: 'ext-1', guard_id: 'g-1', work_date: '2026-05-01' }
    const mov: CoveringMovement = {
      id: 'mov-1',
      guard_id: 'g-1',
      work_date: '2026-05-01',
      movement_type: 'on_duty_borrowed',
    }
    const result = integrateGuardMovement([ext], [mov])
    expect(result.get('ext-1')).toEqual({
      movement_id: 'mov-1',
      movement_type: 'on_duty_borrowed',
    })
  })

  it('returns null for an extension with no covering movement', () => {
    const ext: ExtensionRow = { id: 'ext-1', guard_id: 'g-1', work_date: '2026-05-01' }
    const result = integrateGuardMovement([ext], [])
    expect(result.get('ext-1')).toBeNull()
  })

  it('does not link when the movement is for a different guard', () => {
    const ext: ExtensionRow = { id: 'ext-1', guard_id: 'g-1', work_date: '2026-05-01' }
    const mov: CoveringMovement = {
      id: 'mov-1',
      guard_id: 'g-2', // different guard
      work_date: '2026-05-01',
      movement_type: 'on_duty_borrowed',
    }
    const result = integrateGuardMovement([ext], [mov])
    expect(result.get('ext-1')).toBeNull()
  })

  it('does not link when the movement is for a different date', () => {
    const ext: ExtensionRow = { id: 'ext-1', guard_id: 'g-1', work_date: '2026-05-01' }
    const mov: CoveringMovement = {
      id: 'mov-1',
      guard_id: 'g-1',
      work_date: '2026-05-02', // different date
      movement_type: 'on_duty_borrowed',
    }
    const result = integrateGuardMovement([ext], [mov])
    expect(result.get('ext-1')).toBeNull()
  })

  it('handles multiple extensions — each independently linked or null', () => {
    const extensions: ExtensionRow[] = [
      { id: 'ext-1', guard_id: 'g-1', work_date: '2026-05-01' },
      { id: 'ext-2', guard_id: 'g-2', work_date: '2026-05-01' },
      { id: 'ext-3', guard_id: 'g-3', work_date: '2026-05-01' },
    ]
    const movements: CoveringMovement[] = [
      { id: 'mov-1', guard_id: 'g-1', work_date: '2026-05-01', movement_type: 'on_duty_borrowed' },
      // g-2 has no movement; g-3 also covered
      { id: 'mov-3', guard_id: 'g-3', work_date: '2026-05-01', movement_type: 'on_duty_borrowed' },
    ]
    const result = integrateGuardMovement(extensions, movements)
    expect(result.get('ext-1')).toEqual({ movement_id: 'mov-1', movement_type: 'on_duty_borrowed' })
    expect(result.get('ext-2')).toBeNull()
    expect(result.get('ext-3')).toEqual({ movement_id: 'mov-3', movement_type: 'on_duty_borrowed' })
  })

  it('multiple on_duty_borrowed for same (guard, date) — first wins (equal precedence)', () => {
    const ext: ExtensionRow = { id: 'ext-1', guard_id: 'g-1', work_date: '2026-05-01' }
    const movements: CoveringMovement[] = [
      { id: 'mov-first',  guard_id: 'g-1', work_date: '2026-05-01', movement_type: 'on_duty_borrowed' },
      { id: 'mov-second', guard_id: 'g-1', work_date: '2026-05-01', movement_type: 'on_duty_borrowed' },
    ]
    const result = integrateGuardMovement([ext], movements)
    // First-seen wins when precedence is equal
    expect(result.get('ext-1')).toEqual({ movement_id: 'mov-first', movement_type: 'on_duty_borrowed' })
  })

  it('map has one entry per extension even when no movements provided', () => {
    const extensions: ExtensionRow[] = [
      { id: 'ext-1', guard_id: 'g-1', work_date: '2026-05-01' },
      { id: 'ext-2', guard_id: 'g-2', work_date: '2026-05-02' },
    ]
    const result = integrateGuardMovement(extensions, [])
    expect(result.size).toBe(2)
    expect(result.get('ext-1')).toBeNull()
    expect(result.get('ext-2')).toBeNull()
  })

  it('links via "recalled" covering kind', () => {
    const ext: ExtensionRow = { id: 'ext-1', guard_id: 'g-2', work_date: '2026-05-01' }
    const mov: CoveringMovement = {
      id: 'mov-A:recalled',
      guard_id: 'g-2',
      work_date: '2026-05-01',
      movement_type: 'recalled',
    }
    const result = integrateGuardMovement([ext], [mov])
    expect(result.get('ext-1')).toEqual({
      movement_id: 'mov-A:recalled',
      movement_type: 'recalled',
    })
  })

  it('links via "extended_outgoing" covering kind', () => {
    const ext: ExtensionRow = { id: 'ext-1', guard_id: 'g-3', work_date: '2026-05-01' }
    const mov: CoveringMovement = {
      id: 'mov-A:extended',
      guard_id: 'g-3',
      work_date: '2026-05-01',
      movement_type: 'extended_outgoing',
    }
    const result = integrateGuardMovement([ext], [mov])
    expect(result.get('ext-1')).toEqual({
      movement_id: 'mov-A:extended',
      movement_type: 'extended_outgoing',
    })
  })

  it('on_duty_borrowed wins over recalled and extended_outgoing for the same (guard, date)', () => {
    const ext: ExtensionRow = { id: 'ext-1', guard_id: 'g-1', work_date: '2026-05-01' }
    const movements: CoveringMovement[] = [
      { id: 'mov-ext', guard_id: 'g-1', work_date: '2026-05-01', movement_type: 'extended_outgoing' },
      { id: 'mov-rec', guard_id: 'g-1', work_date: '2026-05-01', movement_type: 'recalled' },
      { id: 'mov-bor', guard_id: 'g-1', work_date: '2026-05-01', movement_type: 'on_duty_borrowed' },
    ]
    const result = integrateGuardMovement([ext], movements)
    expect(result.get('ext-1')).toEqual({
      movement_id: 'mov-bor',
      movement_type: 'on_duty_borrowed',
    })
  })

  it('recalled wins over extended_outgoing when on_duty_borrowed is absent', () => {
    const ext: ExtensionRow = { id: 'ext-1', guard_id: 'g-1', work_date: '2026-05-01' }
    const movements: CoveringMovement[] = [
      { id: 'mov-ext', guard_id: 'g-1', work_date: '2026-05-01', movement_type: 'extended_outgoing' },
      { id: 'mov-rec', guard_id: 'g-1', work_date: '2026-05-01', movement_type: 'recalled' },
    ]
    const result = integrateGuardMovement([ext], movements)
    expect(result.get('ext-1')).toEqual({
      movement_id: 'mov-rec',
      movement_type: 'recalled',
    })
  })
})

describe('deriveCoveringFromAbsence', () => {
  it('returns empty when both JSONB columns are missing / null / unpopulated', () => {
    const row: AbsenceMovementRow = { id: 'mov-1', effective_date: '2026-05-01' }
    expect(deriveCoveringFromAbsence(row)).toEqual([])

    const rowNull: AbsenceMovementRow = {
      id: 'mov-2',
      effective_date: '2026-05-01',
      recalled_guard_data: null,
      extended_guard_data: null,
    }
    expect(deriveCoveringFromAbsence(rowNull)).toEqual([])

    const rowEmpty: AbsenceMovementRow = {
      id: 'mov-3',
      effective_date: '2026-05-01',
      recalled_guard_data: {},
      extended_guard_data: { guard_id: null },
    }
    expect(deriveCoveringFromAbsence(rowEmpty)).toEqual([])
  })

  it('emits a "recalled" covering entry when recalled_guard_data.guard_id is set', () => {
    const row: AbsenceMovementRow = {
      id: 'mov-A',
      effective_date: '2026-05-01',
      recalled_guard_data: { guard_id: 'g-recalled' },
    }
    expect(deriveCoveringFromAbsence(row)).toEqual([
      {
        id: 'mov-A:recalled',
        guard_id: 'g-recalled',
        work_date: '2026-05-01',
        movement_type: 'recalled',
      },
    ])
  })

  it('emits an "extended_outgoing" covering entry when extended_guard_data.guard_id is set', () => {
    const row: AbsenceMovementRow = {
      id: 'mov-A',
      effective_date: '2026-05-01',
      extended_guard_data: { guard_id: 'g-extended' },
    }
    expect(deriveCoveringFromAbsence(row)).toEqual([
      {
        id: 'mov-A:extended',
        guard_id: 'g-extended',
        work_date: '2026-05-01',
        movement_type: 'extended_outgoing',
      },
    ])
  })

  it('emits both entries when both JSONB columns are populated', () => {
    const row: AbsenceMovementRow = {
      id: 'mov-A',
      effective_date: '2026-05-01',
      recalled_guard_data: { guard_id: 'g-recalled' },
      extended_guard_data: { guard_id: 'g-extended' },
    }
    const result = deriveCoveringFromAbsence(row)
    expect(result).toHaveLength(2)
    expect(result[0].movement_type).toBe('recalled')
    expect(result[1].movement_type).toBe('extended_outgoing')
  })

  it('feeds correctly into integrateGuardMovement end-to-end', () => {
    const absence: AbsenceMovementRow = {
      id: 'mov-sl-1',
      effective_date: '2026-05-01',
      recalled_guard_data: { guard_id: 'g-replacement' },
      extended_guard_data: { guard_id: 'g-prior-shift' },
    }
    const covering = deriveCoveringFromAbsence(absence)
    const extensions: ExtensionRow[] = [
      { id: 'ext-1', guard_id: 'g-replacement', work_date: '2026-05-01' },
      { id: 'ext-2', guard_id: 'g-prior-shift', work_date: '2026-05-01' },
      { id: 'ext-3', guard_id: 'g-unrelated',   work_date: '2026-05-01' },
    ]
    const result = integrateGuardMovement(extensions, covering)
    expect(result.get('ext-1')).toEqual({
      movement_id: 'mov-sl-1:recalled',
      movement_type: 'recalled',
    })
    expect(result.get('ext-2')).toEqual({
      movement_id: 'mov-sl-1:extended',
      movement_type: 'extended_outgoing',
    })
    expect(result.get('ext-3')).toBeNull()
  })
})
