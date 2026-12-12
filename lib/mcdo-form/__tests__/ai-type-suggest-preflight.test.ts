// @vitest-environment node
// The read-only check before any type-suggestion ask, run through the REAL budget read, the REAL key-slot read and the REAL
// pickKeySlot rule (only the database is faked). It must answer "open" exactly when the reservation (ai_grammar_reserve /
// ai_grammar_reserve_slotted: spend + estimate <= cap, per slot and app-wide) would admit the call.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({
  budget: { cap_usd: 100, spend_usd: 0 },
  slots: [] as Array<{ slot: number; label: string; cap_usd: number; enabled: boolean; exhausted_at: string | null; exhausted_reason: string | null; month_resets_on: string | null }>,
  spend: [] as Array<{ slot: number; spend_usd: number }>,
}))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({
    rpc: (fn: string) => {
      if (fn === 'ai_grammar_budget_state') return { maybeSingle: async () => ({ data: db.budget, error: null }) }
      if (fn === 'ai_grammar_slot_spend') return Promise.resolve({ data: db.spend, error: null })
      throw new Error(`unexpected rpc ${fn}`)
    },
    from: (table: string) => {
      if (table !== 'ai_grammar_key_slots') throw new Error(`unexpected table ${table}`)
      return { select: () => ({ order: async () => ({ data: db.slots, error: null }) }) }
    },
  }),
}))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn() }))
vi.mock('@/lib/ai-grammar/review', () => ({ runStructuredModelAs: vi.fn() }))

import { aiSuggestionsAvailable, suggestionEstimateUsd, type TypeChoices } from '../ai-type-suggest'
import { resetClientCache } from '@/lib/ai-grammar/keys'

const CHOICES: TypeChoices = { blue: ['Robbery'], red: ['Defective CCTV System'], orange: ['Broken Lighting'], green: ['Others'] }
const store = { choices: async () => CHOICES }
const EST = suggestionEstimateUsd(CHOICES)

const slotRow = (n: number, cap: number, over: Partial<(typeof db.slots)[number]> = {}) => ({
  slot: n, label: `Account ${n}`, cap_usd: cap, enabled: true, exhausted_at: null, exhausted_reason: null, month_resets_on: null, ...over,
})

beforeEach(() => {
  resetClientCache()
  vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test-one')
  vi.stubEnv('ANTHROPIC_API_KEY_2', '')
  vi.stubEnv('ANTHROPIC_API_KEY_UIR', '')
  db.budget = { cap_usd: 100, spend_usd: 0 }
  db.slots = [slotRow(1, 200), slotRow(2, 200)]
  db.spend = [{ slot: 1, spend_usd: 0 }, { slot: 2, spend_usd: 0 }]
})

describe('single-key install (no slot check: the app-wide cap is the only guard)', () => {
  it('open with room, and exactly at cap - estimate', async () => {
    db.budget = { cap_usd: 100, spend_usd: 1 }
    expect(await aiSuggestionsAvailable({ store })).toBe(true)
    db.budget = { cap_usd: 1 + EST, spend_usd: 1 }
    expect(await aiSuggestionsAvailable({ store })).toBe(true)
  })

  it('closed inside the window cap - estimate < spend < cap, where spend normally comes to rest', async () => {
    db.budget = { cap_usd: 100, spend_usd: 100 - EST / 2 }
    expect(await aiSuggestionsAvailable({ store })).toBe(false)
  })

  it('closed at spend == cap and at cap 0', async () => {
    db.budget = { cap_usd: 100, spend_usd: 100 }
    expect(await aiSuggestionsAvailable({ store })).toBe(false)
    db.budget = { cap_usd: 0, spend_usd: 0 }
    expect(await aiSuggestionsAvailable({ store })).toBe(false)
  })
})

describe('two-key pool (real pickKeySlot)', () => {
  beforeEach(() => {
    vi.stubEnv('ANTHROPIC_API_KEY_2', 'sk-ant-test-two')
  })

  it('open when a slot has room for the estimate', async () => {
    expect(await aiSuggestionsAvailable({ store })).toBe(true)
  })

  it('closed when both slot caps are 0 while the app-wide budget is open (R5-B1)', async () => {
    db.slots = [slotRow(1, 0), slotRow(2, 0)]
    expect(await aiSuggestionsAvailable({ store })).toBe(false)
  })

  it('closed when each slot spend equals its cap (R5-B1)', async () => {
    db.slots = [slotRow(1, 50), slotRow(2, 60)]
    db.spend = [{ slot: 1, spend_usd: 50 }, { slot: 2, spend_usd: 60 }]
    expect(await aiSuggestionsAvailable({ store })).toBe(false)
  })

  it('closed when both slots are inside their cap - estimate window, open the moment one has the estimate of room', async () => {
    db.slots = [slotRow(1, 50), slotRow(2, 60)]
    db.spend = [{ slot: 1, spend_usd: 50 - EST / 2 }, { slot: 2, spend_usd: 60 - EST / 2 }]
    expect(await aiSuggestionsAvailable({ store })).toBe(false)
    db.spend = [{ slot: 1, spend_usd: 50 - EST / 2 }, { slot: 2, spend_usd: 60 - EST }]
    expect(await aiSuggestionsAvailable({ store })).toBe(true)
  })

  it('a capped slot 1 does not hide slot 2 with room; an exhausted or disabled slot 2 then closes it', async () => {
    db.slots = [slotRow(1, 10), slotRow(2, 200)]
    db.spend = [{ slot: 1, spend_usd: 10 }, { slot: 2, spend_usd: 0 }]
    expect(await aiSuggestionsAvailable({ store })).toBe(true)
    db.slots = [slotRow(1, 10), slotRow(2, 200, { enabled: false })]
    expect(await aiSuggestionsAvailable({ store })).toBe(false)
  })

  it('closed when the app-wide cap leaves no room even though a slot has plenty', async () => {
    db.budget = { cap_usd: 100, spend_usd: 100 - EST / 2 }
    expect(await aiSuggestionsAvailable({ store })).toBe(false)
  })

  it('closed (fail closed) when the slot spend cannot be read', async () => {
    db.spend = null as unknown as typeof db.spend
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await aiSuggestionsAvailable({ store })).toBe(false)
    spy.mockRestore()
  })
})
