import { describe, it, expect } from 'vitest'
import {
  applyRename,
  byLabel,
  bySortOrderThenLabel,
  canonicalValue,
  filterByQuery,
  findSelected,
  hasNoExactLabel,
  isOptionSelected,
  resolveEmitted,
  selectionAfterUndo,
  typedQuery,
  valueOf,
} from '@/components/managed-combobox/selection'
import type { ManagedOption, RenameOutcome, UndoOutcome } from '@/lib/option-lists/types'

const items: ManagedOption[] = [
  { id: '1', label: 'Makati', count: 44 },
  { id: '2', label: 'Paranaque', count: 1 },
  { id: '3', label: 'Parañaque', count: 4 },
  { id: '4', label: 'Cainta', count: 0 },
]
const out = (o: Partial<UndoOutcome> = {}): UndoOutcome => ({
  action: 'merge', fromLabel: 'Paranaque', toLabel: 'Parañaque', optionId: '3', sourceId: '2',
  restored: 1, skipped: 0, restoredIds: {}, ...o,
})
const renamed = (o: Partial<RenameOutcome> & Pick<RenameOutcome, 'option'>): RenameOutcome => ({
  merged: false, from: '', affected: 0, changeId: null, ...o,
})

describe('label helpers', () => {
  it('valueOf emits the id for id-kind and the label otherwise', () => {
    expect(valueOf(true, items[0])).toBe('1')
    expect(valueOf(false, items[0])).toBe('Makati')
  })
  it('canonicalValue resolves a case/space variant to the listed label (label kind only)', () => {
    expect(canonicalValue(items, false, ' makati ')).toBe('Makati')
    expect(canonicalValue(items, false, 'Brgy 5')).toBe('Brgy 5')
    expect(canonicalValue(items, true, ' makati ')).toBe(' makati ')
  })
  it('resolveEmitted maps a variant to the list spelling, and leaves an id alone', () => {
    expect(resolveEmitted(items, false, 'MAKATI')).toBe('Makati')
    expect(resolveEmitted(items, true, 'MAKATI')).toBe('MAKATI')
  })
  it('findSelected matches the exact label, or the id for id-kind', () => {
    expect(findSelected(items, false, 'Makati')).toBe(items[0])
    expect(findSelected(items, false, 'makati')).toBeNull() // callers resolve the variant first
    expect(findSelected(items, true, '4')).toBe(items[3])
    expect(findSelected(items, true, 'zz')).toBeNull()
  })
  it('isOptionSelected is case-insensitive for labels, exact for ids, never true for empty', () => {
    expect(isOptionSelected(false, 'makati', items[0])).toBe(true)
    expect(isOptionSelected(false, '', items[0])).toBe(false)
    expect(isOptionSelected(true, '1', items[0])).toBe(true)
    expect(isOptionSelected(true, 'Makati', items[0])).toBe(false)
  })
  it('hasNoExactLabel / filterByQuery / typedQuery', () => {
    expect(hasNoExactLabel(items, 'makati')).toBe(false)
    expect(hasNoExactLabel(items, 'Taytay')).toBe(true)
    expect(hasNoExactLabel(items, '')).toBe(false)
    expect(filterByQuery(items, 'para').map((o) => o.id)).toEqual(['2', '3'])
    expect(filterByQuery(items, '')).toBe(items)
    expect(typedQuery('  Taytay   Rizal ')).toBe('Taytay Rizal')
  })
  it('byLabel sorts case-insensitively', () => {
    expect([{ id: 'a', label: 'bacoor' }, { id: 'b', label: 'Angono' }].sort(byLabel).map((o) => o.id)).toEqual(['b', 'a'])
  })
})

describe('applyRename', () => {
  it('a plain rename relabels the entry and re-sorts the list (by label by default)', () => {
    const next = applyRename(items, items[3], renamed({ option: { id: '4', label: 'Cainta, Rizal' } }))
    expect(next.map((o) => o.label)).toEqual(['Cainta, Rizal', 'Makati', 'Paranaque', 'Parañaque'])
    expect(next[0].count).toBe(0)
    expect(items[3].label).toBe('Cainta') // input untouched
  })
  it('a merge drops the source and adds its records to the target', () => {
    const next = applyRename(items, items[1], renamed({ option: { id: '3', label: 'Parañaque' }, merged: true, affected: 1 }))
    expect(next.map((o) => o.id)).toEqual(['1', '3', '4'])
    expect(next.find((o) => o.id === '3')?.count).toBe(5)
  })
  it('a merge into an entry this tab does not have yet inserts it, sorted', () => {
    const next = applyRename(items, items[3], renamed({ option: { id: '9', label: 'Bacoor' }, merged: true, affected: 2 }))
    expect(next.map((o) => o.label)).toEqual(['Bacoor', 'Makati', 'Paranaque', 'Parañaque'])
    expect(next[0].count).toBe(2)
  })
})

describe('applyRename with a sortOrder comparator', () => {
  const ordered: ManagedOption[] = [
    { id: 'z', label: 'Zeta', count: 1, sortOrder: 1 },
    { id: 'a', label: 'Alpha', count: 2, sortOrder: 2 },
  ]
  it('bySortOrderThenLabel: sortOrder first, label breaks a tie, a missing sortOrder counts as 0', () => {
    const list: ManagedOption[] = [{ id: '1', label: 'B', sortOrder: 2 }, { id: '2', label: 'a', sortOrder: 2 }, { id: '3', label: 'Z' }]
    expect(list.sort(bySortOrderThenLabel).map((o) => o.id)).toEqual(['3', '2', '1'])
  })
  it('a relabel keeps the entry where its sortOrder puts it', () => {
    const next = applyRename(ordered, ordered[0], renamed({ option: { id: 'z', label: 'Omega' } }), bySortOrderThenLabel)
    expect(next.map((o) => o.label)).toEqual(['Omega', 'Alpha'])
  })
  it('a merge into an entry this tab lacks inserts it by sortOrder', () => {
    const next = applyRename(ordered, ordered[1], renamed({ option: { id: 'n', label: 'Newbie', sortOrder: 0 }, merged: true, affected: 3 }), bySortOrderThenLabel)
    expect(next.map((o) => o.label)).toEqual(['Newbie', 'Zeta'])
  })
})

describe('selectionAfterUndo', () => {
  const base = { isId: false, items, boundRecord: undefined }
  describe('rule 1: this tab moved the selection', () => {
    it('puts the old value back when the selection is still where the change left it', () => {
      const r = selectionAfterUndo({ ...base, current: 'Parañaque', ctx: { before: 'Paranaque', after: 'Parañaque' }, out: out() })
      expect(r).toEqual({ value: 'Paranaque', option: items[1] })
    })
    it('matches the "still there" test case-insensitively for labels, exactly for ids', () => {
      expect(selectionAfterUndo({ ...base, current: 'parañaque', ctx: { before: 'Paranaque', after: 'Parañaque' }, out: out() })?.value).toBe('Paranaque')
      expect(selectionAfterUndo({ ...base, isId: true, current: 'PARAÑAQUE', ctx: { before: '2', after: '3' }, out: out() })).toBeNull()
    })
    it('leaves a selection the user changed since', () => {
      expect(selectionAfterUndo({ ...base, current: 'Makati', ctx: { before: 'Paranaque', after: 'Parañaque' }, out: out() })).toBeNull()
    })
    it('never falls through to rule 2, even when the bound record was restored', () => {
      const r = selectionAfterUndo({
        ...base, current: 'Makati', ctx: { before: 'Paranaque', after: 'Parañaque' },
        boundRecord: { table: 'detachments', id: 'd1' }, out: out({ restoredIds: { detachments: ['d1'] } }),
      })
      expect(r).toBeNull()
    })
    it('does nothing when the value is already the target', () => {
      expect(selectionAfterUndo({ ...base, current: 'Paranaque', ctx: { before: 'Paranaque', after: 'Paranaque' }, out: out() })).toBeNull()
    })
    it('a deleted selection (after is empty) comes back as the entry, or a stand-in from the outcome', () => {
      const del = out({ action: 'delete', fromLabel: 'Cainta', toLabel: null, optionId: '4', sourceId: null })
      expect(selectionAfterUndo({ ...base, current: '', ctx: { before: 'Cainta', after: '' }, out: del })?.option).toBe(items[3])
      const gone = selectionAfterUndo({ ...base, items: [], current: '', ctx: { before: 'Cainta', after: '' }, out: del })
      expect(gone).toEqual({ value: 'Cainta', option: { id: '4', label: 'Cainta' } })
    })
  })

  describe('rule 2: the bound record was restored and this tab did not move the selection', () => {
    const bound = { table: 'detachments', id: 'd1' }
    const restored = out({ restoredIds: { detachments: ['d1'] } })
    it('follows the record back (label kind: the from-label)', () => {
      expect(selectionAfterUndo({ ...base, current: 'Parañaque', ctx: undefined, boundRecord: bound, out: restored })?.value).toBe('Paranaque')
    })
    it('a ctx whose before equals after is not a move: rule 2 applies', () => {
      expect(selectionAfterUndo({ ...base, current: 'Parañaque', ctx: { before: 'Parañaque', after: 'Parañaque' }, boundRecord: bound, out: restored })?.value).toBe('Paranaque')
    })
    it('id kind follows to the re-created source id', () => {
      expect(selectionAfterUndo({ ...base, isId: true, current: '3', ctx: undefined, boundRecord: bound, out: restored })?.value).toBe('2')
    })
    it('id kind of a plain rename (no source) stays on the option id, so nothing moves', () => {
      const plain = out({ action: 'rename', sourceId: null, restoredIds: { detachments: ['d1'] } })
      expect(selectionAfterUndo({ ...base, isId: true, current: '3', ctx: undefined, boundRecord: bound, out: plain })).toBeNull()
    })
    it('ignores a record the undo skipped, or a different table', () => {
      expect(selectionAfterUndo({ ...base, current: 'Parañaque', ctx: undefined, boundRecord: bound, out: out({ restoredIds: { detachments: ['d9'] } }) })).toBeNull()
      expect(selectionAfterUndo({ ...base, current: 'Parañaque', ctx: undefined, boundRecord: bound, out: out({ restoredIds: { employees: ['d1'] } }) })).toBeNull()
    })
    it('a change that deleted the entry (toLabel null) leaves the field alone', () => {
      const del = out({ action: 'delete', toLabel: null, fromLabel: 'Cainta', optionId: '4', sourceId: null, restoredIds: { detachments: ['d1'] } })
      expect(selectionAfterUndo({ ...base, current: '', ctx: undefined, boundRecord: bound, out: del })).toBeNull()
    })
    it('leaves a selection that does not point at the undone result', () => {
      expect(selectionAfterUndo({ ...base, current: 'Makati', ctx: undefined, boundRecord: bound, out: restored })).toBeNull()
    })
    it('does nothing without a bound record', () => {
      expect(selectionAfterUndo({ ...base, current: 'Parañaque', ctx: undefined, out: restored })).toBeNull()
    })
  })
})
