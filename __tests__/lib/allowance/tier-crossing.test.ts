import { describe, test, expect } from 'vitest'
import {
  findTierCrossings,
  type SupervisorStandardSnapshot,
} from '@/lib/allowance/tier-crossing'

const SNAP = (
  employee_id: string,
  full_name: string,
  standard: string | 'Pro-Rated' | null,
): SupervisorStandardSnapshot => ({ employee_id, full_name, standard })

describe('findTierCrossings', () => {
  test('no crossings when nothing changed', () => {
    const a = [SNAP('e1', 'Vorisa F.', '2500'), SNAP('e2', 'Smith J.', '3000')]
    expect(findTierCrossings(a, a)).toEqual([])
  })

  test('numeric → different numeric → crossing', () => {
    const before = [SNAP('e1', 'Vorisa F.', '2500')]
    const after  = [SNAP('e1', 'Vorisa F.', '3000')]
    expect(findTierCrossings(before, after)).toEqual([
      { employee_id: 'e1', full_name: 'Vorisa F.', old_standard: '2500', new_standard: '3000' },
    ])
  })

  test('numeric → same numeric (different format like "2500" vs "2500.00") → not a crossing', () => {
    expect(findTierCrossings(
      [SNAP('e1', 'Vorisa F.', '2500')],
      [SNAP('e1', 'Vorisa F.', '2500.00')],
    )).toEqual([])
  })

  test('Pro-Rated → numeric → not flagged (role change, not crossing)', () => {
    expect(findTierCrossings(
      [SNAP('e1', 'Vorisa F.', 'Pro-Rated')],
      [SNAP('e1', 'Vorisa F.', '2500')],
    )).toEqual([])
  })

  test('numeric → Pro-Rated → not flagged (role change)', () => {
    expect(findTierCrossings(
      [SNAP('e1', 'Vorisa F.', '2500')],
      [SNAP('e1', 'Vorisa F.', 'Pro-Rated')],
    )).toEqual([])
  })

  test('null → numeric (new supervisor added) → not flagged', () => {
    expect(findTierCrossings(
      [],
      [SNAP('e1', 'Vorisa F.', '2500')],
    )).toEqual([])
  })

  test('numeric → null (supervisor removed) → not flagged', () => {
    expect(findTierCrossings(
      [SNAP('e1', 'Vorisa F.', '2500')],
      [],
    )).toEqual([])
  })

  test('multiple supervisors with mixed changes → only true crossings returned', () => {
    const before = [
      SNAP('e1', 'Vorisa F.',  '2500'),
      SNAP('e2', 'Smith J.', '3000'),
      SNAP('e3', 'Cruz M.',  'Pro-Rated'),
      SNAP('e4', 'Reyes K.', '4000'),
    ]
    const after = [
      SNAP('e1', 'Vorisa F.',  '3000'),       // crossed
      SNAP('e2', 'Smith J.', '3000'),       // unchanged
      SNAP('e3', 'Cruz M.',  'Pro-Rated'),  // unchanged
      SNAP('e4', 'Reyes K.', '4500'),       // crossed
    ]
    expect(findTierCrossings(before, after)).toEqual([
      { employee_id: 'e1', full_name: 'Vorisa F.',  old_standard: '2500', new_standard: '3000' },
      { employee_id: 'e4', full_name: 'Reyes K.', old_standard: '4000', new_standard: '4500' },
    ])
  })

  test('full_name is taken from the AFTER snapshot (admin may have renamed)', () => {
    const r = findTierCrossings(
      [SNAP('e1', 'OLD Name',  '2500')],
      [SNAP('e1', 'NEW Name',  '3000')],
    )
    expect(r).toEqual([{ employee_id: 'e1', full_name: 'NEW Name', old_standard: '2500', new_standard: '3000' }])
  })
})
