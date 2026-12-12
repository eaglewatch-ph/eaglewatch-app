import { describe, it, expect } from 'vitest'
import { shouldAskAutoClose } from './auto-close-ask'

// One case table: the SQL twin is save_idof_entry's v_eligible (supabase/tests/idof_auto_close_choice.test.sql asserts the same cases).
const L = (id: string, end_date: string | null) => ({ id, end_date })
const base = { editingId: null, postType: 'temporary', endDate: '2026-12-01', storeStatus: 'operational' }

describe('shouldAskAutoClose', () => {
  it.each([
    ['a temporary last line on an operational store', { ledger: [L('a', '2026-11-01')] }, true],
    ['a single_post store', { ledger: [], storeStatus: 'single_post' }, true],
    ['an empty ledger (the first line)', { ledger: [] }, true],
    ['another line ends on the same day (tie: still the last)', { ledger: [L('a', '2026-12-01')] }, true],
    ['another line ends later', { ledger: [L('a', '2026-12-02')] }, false],
    ['another line is open-ended', { ledger: [L('a', null)] }, false],
    ['the only open-ended line is the one being edited', { ledger: [L('a', null)], editingId: 'a' }, true],
    ['a permanent line', { ledger: [], postType: 'permanent' }, false],
    ['no end date', { ledger: [], endDate: null }, false],
    ['a terminated store', { ledger: [], storeStatus: 'terminated' }, false],
    ['an unknown store status', { ledger: [], storeStatus: null }, false],
  ])('%s -> %s', (_name, over, expected) => {
    expect(shouldAskAutoClose({ ...base, ...over } as Parameters<typeof shouldAskAutoClose>[0])).toBe(expected)
  })
})
