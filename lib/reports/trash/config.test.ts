import { describe, it, expect } from 'vitest'
import { TRASH_TABS, TRASH_TAB_KEYS, isTrashTabKey, trashTabConfig } from './config'

describe('TRASH_TABS registry', () => {
  it('has exactly the 8 known tabs in a stable order', () => {
    expect(TRASH_TAB_KEYS).toEqual([
      'uir', 'ci', 'soundoff', 'guard_soundoff',
      'inspection', 'inspection_ps_sp', 'inspection_det', 'inspection_ps_det',
    ])
  })
  it('every tab selects id, deleted_at and deleted_by (needed by the loader)', () => {
    for (const t of TRASH_TABS) {
      expect(t.select).toContain('id')
      expect(t.select).toContain('deleted_at')
      expect(t.select).toContain('deleted_by')
    }
  })
  it('every tab has a non-empty table + label and at least one search source', () => {
    for (const t of TRASH_TABS) {
      expect(t.table.length).toBeGreaterThan(0)
      expect(t.label.length).toBeGreaterThan(0)
      expect(t.textCols.length + t.nameRefs.length).toBeGreaterThan(0)
    }
  })
  it('never adds a status column to guard_soundoffs (invariant #1)', () => {
    const gs = trashTabConfig('guard_soundoff')
    expect(gs.select).not.toContain('status')
  })
  it('embeds detachments (not stores) on the store_id inspection tabs (invariant #4)', () => {
    for (const key of ['inspection', 'inspection_ps_sp'] as const) {
      const cfg = trashTabConfig(key)
      expect(cfg.select).toContain('detachments(name)')
      expect(cfg.select).not.toContain('stores(')
    }
  })
})

describe('isTrashTabKey / trashTabConfig', () => {
  it('accepts known keys and rejects junk', () => {
    expect(isTrashTabKey('uir')).toBe(true)
    expect(isTrashTabKey('nope')).toBe(false)
    expect(isTrashTabKey(undefined)).toBe(false)
  })
  it('returns the config for a key', () => {
    expect(trashTabConfig('ci').table).toBe('sa_critical_incidents')
  })
})
