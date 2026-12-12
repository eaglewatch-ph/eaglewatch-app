import { describe, it, expect } from 'vitest'
import { undoMessage, describeChange } from './undo-format'

describe('undoMessage', () => {
  it('says plain Undone when nothing was restored or skipped', () => {
    expect(undoMessage({ restored: 0, skipped: 0 })).toBe('Undone.')
  })
  it('pluralises restored records', () => {
    expect(undoMessage({ restored: 3, skipped: 0 })).toBe('Undone — restored 3 records.')
  })
  it('singular restored + singular skipped', () => {
    expect(undoMessage({ restored: 1, skipped: 1 })).toBe('Undone — restored 1 record. 1 record was skipped because it was edited since.')
  })
  it('plural restored + plural skipped', () => {
    expect(undoMessage({ restored: 2, skipped: 2 })).toBe('Undone — restored 2 records. 2 records were skipped because they were edited since.')
  })
})

describe('describeChange', () => {
  const base = { fromLabel: 'A', toLabel: 'B', undoOf: null }
  it('describes each action', () => {
    expect(describeChange({ ...base, action: 'rename' })).toBe('Renamed “A” to “B”')
    expect(describeChange({ ...base, action: 'merge' })).toBe('Merged “A” into “B”')
    expect(describeChange({ ...base, toLabel: null, action: 'delete' })).toBe('Deleted “A”')
    expect(describeChange({ ...base, action: 'undo', undoOf: 12 })).toBe('Undid change #12')
  })
})
