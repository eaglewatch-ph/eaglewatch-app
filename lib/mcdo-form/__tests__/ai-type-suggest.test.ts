// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/ai-grammar/review', () => ({ runStructuredModelAs: vi.fn() }))
const budgetMock = vi.hoisted(() => ({ getBudgetState: vi.fn(), aiSlotAvailable: vi.fn() }))
vi.mock('@/lib/ai-grammar/settings', () => ({ getBudgetState: budgetMock.getBudgetState }))
vi.mock('@/lib/ai-grammar/key-pool', () => ({ aiSlotAvailable: budgetMock.aiSlotAvailable }))

import {
  SUGGEST_FIELD_MAX_CHARS,
  SUGGEST_TYPE_MAX_CHARS,
  aiSuggestionsAvailable,
  attemptMcdoTypeSuggestion,
  parseTypeSuggestion,
  requestMcdoTypeSuggestion,
  suggestMcdoType,
  suggestionEstimateUsd,
  typeSuggestionSchema,
  type SuggestFacts,
  type SuggestRow,
  type TypeChoices,
  type TypeSuggestStore,
} from '../ai-type-suggest'
import { GRAMMAR_MODELS, estimateRequestCostUsd } from '@/lib/ai-grammar/config'

const CHOICES: TypeChoices = {
  blue: ['Robbery'],
  red: ['Defective CCTV System', 'Broken Alarm  '], // trailing spaces are McDo's
  orange: ['Broken Lighting'],
  green: ['Others'],
}
const ROW: SuggestRow = { uirId: 'u1', state: 'held', inputRev: 5, overrideMcdoType: null, aiSuggestedType: null }
const FACTS: SuggestFacts = { what: 'the cctv monitor was dark', why: 'power cable cut', how: 'found by the guard', ourColour: 'red', ourType: 'Odd Thing' }

function fakeStore(over: { row?: SuggestRow | null; facts?: SuggestFacts | null; choices?: TypeChoices | null; save?: TypeSuggestStore['save'] } = {}) {
  const saved: Array<{ row: SuggestRow; type: string }> = []
  const store: TypeSuggestStore = {
    sendRow: async () => (over.row === undefined ? ROW : over.row),
    facts: async () => (over.facts === undefined ? FACTS : over.facts),
    choices: async () => (over.choices === undefined ? CHOICES : over.choices),
    save: over.save ?? (async (row, type) => { saved.push({ row, type }); return true }),
  }
  return { store, saved }
}

describe('suggestMcdoType', () => {
  it('asks the model once with every live choice, stores the pick in the same state', async () => {
    const { store, saved } = fakeStore()
    const run = vi.fn(async () => ({ status: 'ok' as const, text: JSON.stringify({ type: 'Defective CCTV System' }) }))
    expect(await suggestMcdoType('u1', { store, run })).toBe('Defective CCTV System')
    expect(run).toHaveBeenCalledTimes(1)
    const [args] = run.mock.calls[0] as unknown as [{ actor: null; reportId: string; userContent: string; schema: { properties: { type: { enum: string[] } } } }]
    expect(args.reportId).toBe('u1')
    expect(args.schema.properties.type.enum).toEqual(['Robbery', 'Defective CCTV System', 'Broken Alarm  ', 'Broken Lighting', 'Others'])
    expect(JSON.parse(args.userContent).choices_by_colour.red).toEqual(['Defective CCTV System', 'Broken Alarm  '])
    expect(saved).toEqual([{ row: ROW, type: 'Defective CCTV System' }])
  })

  it('a reply that is not a live choice (even by whitespace) stores nothing', async () => {
    const { store, saved } = fakeStore()
    const run = vi.fn(async () => ({ status: 'ok' as const, text: JSON.stringify({ type: 'Broken Alarm' }) }))
    expect(await suggestMcdoType('u1', { store, run })).toBeNull()
    expect(saved).toEqual([])
  })

  it('a paused budget gives no suggestion and does not throw', async () => {
    const { store, saved } = fakeStore()
    const run = vi.fn(async () => ({ status: 'paused' as const }))
    expect(await suggestMcdoType('u1', { store, run })).toBeNull()
    expect(saved).toEqual([])
  })

  it('a failed call gives no suggestion', async () => {
    const { store } = fakeStore()
    const run = vi.fn(async () => ({ status: 'failed' as const, outcome: 'error' as const, errorCode: 'api_500' }))
    expect(await suggestMcdoType('u1', { store, run })).toBeNull()
  })

  it('a thrown error is swallowed (classification never fails because of it)', async () => {
    const { store } = fakeStore()
    const run = vi.fn(async () => { throw new Error('boom') })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await suggestMcdoType('u1', { store, run })).toBeNull()
    spy.mockRestore()
  })

  it('an existing suggestion or override is kept: no model call', async () => {
    const run = vi.fn()
    expect(await suggestMcdoType('u1', { store: fakeStore({ row: { ...ROW, aiSuggestedType: 'Others' } }).store, run })).toBe('Others')
    expect(await suggestMcdoType('u1', { store: fakeStore({ row: { ...ROW, overrideMcdoType: 'Robbery' } }).store, run })).toBeNull()
    expect(run).not.toHaveBeenCalled()
  })

  it('a locked row, a missing row or empty text asks nothing', async () => {
    const run = vi.fn()
    expect(await suggestMcdoType('u1', { store: fakeStore({ row: { ...ROW, state: 'sent' } }).store, run })).toBeNull()
    expect(await suggestMcdoType('u1', { store: fakeStore({ row: null }).store, run })).toBeNull()
    expect(await suggestMcdoType('u1', { store: fakeStore({ facts: { ...FACTS, what: '  ' } }).store, run })).toBeNull()
    expect(await suggestMcdoType('u1', { store: fakeStore({ choices: null }).store, run })).toBeNull()
    expect(run).not.toHaveBeenCalled()
  })

  it('a row that moved on (save answers false) returns null', async () => {
    const { store } = fakeStore({ save: async () => false })
    const run = vi.fn(async () => ({ status: 'ok' as const, text: JSON.stringify({ type: 'Others' }) }))
    expect(await suggestMcdoType('u1', { store, run })).toBeNull()
  })

  it('requestMcdoTypeSuggestion has the void shape ClassifyDeps wants', async () => {
    // No store given and no DB: the default path fails closed to null; the point is the void return.
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(requestMcdoTypeSuggestion('u1')).resolves.toBeUndefined()
    spy.mockRestore()
  })
})

describe('attemptMcdoTypeSuggestion (was a model call possible at all?)', () => {
  const ok = async () => ({ status: 'ok' as const, text: JSON.stringify({ type: 'Others' }) })

  it('a paused budget is NOT attempted: no call was made, the caller may un-stamp the row', async () => {
    const run = vi.fn(async () => ({ status: 'paused' as const }))
    expect(await attemptMcdoTypeSuggestion('u1', { store: fakeStore().store, run })).toEqual({ type: null, attempted: false })
  })

  it('no usable form definition (no choices to offer) is NOT attempted', async () => {
    const run = vi.fn()
    expect(await attemptMcdoTypeSuggestion('u1', { store: fakeStore({ choices: null }).store, run })).toEqual({ type: null, attempted: false })
    expect(run).not.toHaveBeenCalled()
  })

  it('a failed call, a thrown error and an unusable reply all count as attempted', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const failed = vi.fn(async () => ({ status: 'failed' as const, outcome: 'error' as const, errorCode: 'api_500' }))
    expect((await attemptMcdoTypeSuggestion('u1', { store: fakeStore().store, run: failed })).attempted).toBe(true)
    const thrown = vi.fn(async () => { throw new Error('boom') })
    expect((await attemptMcdoTypeSuggestion('u1', { store: fakeStore().store, run: thrown })).attempted).toBe(true)
    const junk = vi.fn(async () => ({ status: 'ok' as const, text: 'not json' }))
    expect(await attemptMcdoTypeSuggestion('u1', { store: fakeStore().store, run: junk })).toEqual({ type: null, attempted: true })
    spy.mockRestore()
  })

  it('a row with nothing of its own to ask (empty text, locked, missing) stays attempted so it is not retried every run', async () => {
    const run = vi.fn()
    expect((await attemptMcdoTypeSuggestion('u1', { store: fakeStore({ facts: { ...FACTS, what: ' ' } }).store, run })).attempted).toBe(true)
    expect((await attemptMcdoTypeSuggestion('u1', { store: fakeStore({ row: null }).store, run })).attempted).toBe(true)
    expect((await attemptMcdoTypeSuggestion('u1', { store: fakeStore({ row: { ...ROW, state: 'sent' } }).store, run })).attempted).toBe(true)
  })

  it('a stored suggestion is attempted with the type', async () => {
    expect(await attemptMcdoTypeSuggestion('u1', { store: fakeStore().store, run: ok })).toEqual({ type: 'Others', attempted: true })
  })
})

describe('parseTypeSuggestion / typeSuggestionSchema', () => {
  it('accepts only an exact live choice', () => {
    expect(parseTypeSuggestion('{"type":"Others"}', CHOICES)).toBe('Others')
    expect(parseTypeSuggestion('{"type":"others"}', CHOICES)).toBeNull()
    expect(parseTypeSuggestion('not json', CHOICES)).toBeNull()
    expect(parseTypeSuggestion('{"type":3}', CHOICES)).toBeNull()
  })
  it('drops blank choices from the enum', () => {
    const schema = typeSuggestionSchema({ ...CHOICES, green: ['Others', '  '] }) as { properties: { type: { enum: string[] } } }
    expect(schema.properties.type.enum).not.toContain('  ')
  })
})

describe('aiSuggestionsAvailable (the read-only check before any stamp)', () => {
  const ESTIMATE = suggestionEstimateUsd(CHOICES)
  const budget = (spendUsd: number, capUsd: number) => ({ capUsd, spendUsd, filingPaused: false, reviewPaused: spendUsd >= capUsd, unavailable: false })
  const set = (b: unknown, slot: boolean | Error = true) => {
    budgetMock.getBudgetState.mockReset()
    budgetMock.aiSlotAvailable.mockReset()
    if (b instanceof Error) budgetMock.getBudgetState.mockRejectedValue(b)
    else budgetMock.getBudgetState.mockResolvedValue(b)
    if (slot instanceof Error) budgetMock.aiSlotAvailable.mockRejectedValue(slot)
    else budgetMock.aiSlotAvailable.mockResolvedValue(slot)
  }
  const store = { choices: async (): Promise<TypeChoices | null> => CHOICES }

  it('the estimate is a positive, bounded worst case that grows with the choices', () => {
    expect(ESTIMATE).toBeGreaterThan(0)
    expect(suggestionEstimateUsd({ ...CHOICES, red: [...CHOICES.red, 'x'.repeat(5000)] })).toBeGreaterThan(ESTIMATE)
  })

  it('is true when the budget has room for one more call and a key slot can take it', async () => {
    set(budget(1, 10))
    expect(await aiSuggestionsAvailable({ store })).toBe(true)
  })

  it('asks the key slots with the SAME estimate it tests the app-wide cap with', async () => {
    set(budget(1, 10))
    await aiSuggestionsAvailable({ store })
    expect(budgetMock.aiSlotAvailable).toHaveBeenCalledWith(ESTIMATE)
  })

  it('is true while only FILING is paused (review runs to 100% of the cap, like reserveRuns)', async () => {
    set({ ...budget(1, 10), filingPaused: true })
    expect(await aiSuggestionsAvailable({ store })).toBe(true)
  })

  describe('app-wide cap, the reservation rule (spend + estimate <= cap)', () => {
    it('spend exactly at cap - estimate is still open', async () => {
      set(budget(1, 1 + ESTIMATE))
      expect(await aiSuggestionsAvailable({ store })).toBe(true)
    })
    it('spend just under cap - estimate is open', async () => {
      set(budget(1, 1 + ESTIMATE + 0.01))
      expect(await aiSuggestionsAvailable({ store })).toBe(true)
    })
    it('spend inside the window cap - estimate < spend < cap is closed (reserve would refuse), slots not asked', async () => {
      set(budget(10 - ESTIMATE / 2, 10))
      expect(await aiSuggestionsAvailable({ store })).toBe(false)
      expect(budgetMock.aiSlotAvailable).not.toHaveBeenCalled()
    })
    it('spend one cent over cap - estimate is closed', async () => {
      set(budget(10 - ESTIMATE + 0.01, 10))
      expect(await aiSuggestionsAvailable({ store })).toBe(false)
    })
    it('spend == cap is closed', async () => {
      set(budget(10, 10))
      expect(await aiSuggestionsAvailable({ store })).toBe(false)
    })
    it('cap 0 is closed, even with nothing spent', async () => {
      set(budget(0, 0))
      expect(await aiSuggestionsAvailable({ store })).toBe(false)
    })
  })

  it('is false when every key slot is exhausted or capped', async () => {
    set(budget(1, 10), false)
    expect(await aiSuggestionsAvailable({ store })).toBe(false)
  })

  it('is false when the form has no usable choices (the ask would be given back)', async () => {
    set(budget(1, 10))
    expect(await aiSuggestionsAvailable({ store: { choices: async () => null } })).toBe(false)
    expect(budgetMock.getBudgetState).not.toHaveBeenCalled()
  })

  it('fails closed when the budget read is flagged unavailable or any read throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    set({ capUsd: 0, spendUsd: 0, filingPaused: true, reviewPaused: true, unavailable: true })
    expect(await aiSuggestionsAvailable({ store })).toBe(false)
    set(new Error('db down'))
    expect(await aiSuggestionsAvailable({ store })).toBe(false)
    set(budget(1, 10), new Error('db down'))
    expect(await aiSuggestionsAvailable({ store })).toBe(false)
    set(budget(1, 10))
    expect(await aiSuggestionsAvailable({ store: { choices: async () => { throw new Error('db down') } } })).toBe(false)
    spy.mockRestore()
  })
})

describe('the suggestion call reserves its own per-call estimate, never above what the check tests', () => {
  // What runStructuredModelAs reserves: the caller's fixed estimate, else the estimate priced from the request.
  const reservedFor = (args: { estimatedCostUsd?: number; userContent: string }) =>
    args.estimatedCostUsd ?? estimateRequestCostUsd(GRAMMAR_MODELS.uir, args.userContent.length)
  type RunArgs = { estimatedCostUsd?: number; userContent: string; sentTexts: Record<string, string> }
  async function reservedWith(facts: SuggestFacts, choices: TypeChoices = CHOICES): Promise<{ reserved: number; args: RunArgs }> {
    const { store } = fakeStore({ facts, choices })
    const run = vi.fn(async (_args: unknown) => ({ status: 'ok' as const, text: JSON.stringify({ type: 'Robbery' }) }))
    await suggestMcdoType('u1', { store, run })
    const [args] = run.mock.calls[0] as unknown as [RunArgs]
    return { reserved: reservedFor(args), args }
  }

  it('a short report reserves the per-call estimate (priced from its own request), well below the worst case', async () => {
    const { reserved, args } = await reservedWith(FACTS)
    expect(reserved).toBe(estimateRequestCostUsd(GRAMMAR_MODELS.uir, args.userContent.length))
    expect(reserved).toBeLessThan(suggestionEstimateUsd(CHOICES))
  })

  it('whatever the text length, the reservation never exceeds the worst case the check tests', async () => {
    const { reserved } = await reservedWith({ ...FACTS, what: 'w'.repeat(20_000), why: 'y'.repeat(20_000), how: 'h'.repeat(20_000), ourType: 't'.repeat(900) })
    expect(reserved).toBeLessThanOrEqual(suggestionEstimateUsd(CHOICES))
  })

  // JSON.stringify makes these up to 6x longer than they are (\u0001), so the request outgrows the 'a'-text the check prices.
  const NASTY: Array<[string, string]> = [
    ['double quotes', '"'], ['newlines', '\n'], ['backslashes', '\\'], ['control characters', '\u0001'], ['non-BMP / emoji', '\u{1F600}'],
  ]
  it.each(NASTY)('escaped text (%s) at the bounds never reserves more than the check tests', async (_name, ch) => {
    const { reserved } = await reservedWith({
      what: 'x' + ch.repeat(SUGGEST_FIELD_MAX_CHARS - 1), why: ch.repeat(SUGGEST_FIELD_MAX_CHARS), how: ch.repeat(SUGGEST_FIELD_MAX_CHARS),
      ourColour: 'red', ourType: ch.repeat(SUGGEST_TYPE_MAX_CHARS),
    })
    expect(reserved).toBeLessThanOrEqual(suggestionEstimateUsd(CHOICES))
  })

  it('a long ourColour is clipped, so it cannot push the reservation past the check either', async () => {
    const { reserved, args } = await reservedWith({ ...FACTS, ourColour: '\u0001'.repeat(50_000) })
    expect(reserved).toBeLessThanOrEqual(suggestionEstimateUsd(CHOICES))
    expect(args.userContent.length).toBeLessThan(10_000)
  })

  it('escaped text with escaping choices too: reservation <= check for the same choices', async () => {
    const choices: TypeChoices = { ...CHOICES, red: ['"\n\\\u0001 odd', ...CHOICES.red] }
    const { reserved } = await reservedWith({ what: '"'.repeat(SUGGEST_FIELD_MAX_CHARS), why: '\u0001'.repeat(SUGGEST_FIELD_MAX_CHARS), how: '\n'.repeat(SUGGEST_FIELD_MAX_CHARS), ourColour: 'red', ourType: '\\'.repeat(SUGGEST_TYPE_MAX_CHARS) }, choices)
    expect(reserved).toBeLessThanOrEqual(suggestionEstimateUsd(choices))
  })

  it('the check still tests the worst case: it refuses where only the worst case does not fit', async () => {
    const perCall = (await reservedWith(FACTS)).reserved
    const worst = suggestionEstimateUsd(CHOICES)
    const cap = (perCall + worst) / 2 // spend 0: the per-call estimate fits, the worst case does not
    budgetMock.getBudgetState.mockReset()
    budgetMock.aiSlotAvailable.mockReset()
    budgetMock.getBudgetState.mockResolvedValue({ capUsd: cap, spendUsd: 0, filingPaused: false, reviewPaused: false, unavailable: false })
    budgetMock.aiSlotAvailable.mockResolvedValue(true)
    expect(await aiSuggestionsAvailable({ store: { choices: async () => CHOICES } })).toBe(false)
  })

  it('clips each narrative field and our type to their bounds, in the prompt and in the recorded sent texts', async () => {
    const { store } = fakeStore({ facts: { ...FACTS, what: 'w'.repeat(9000), why: 'y'.repeat(9000), how: 'h'.repeat(9000), ourType: 't'.repeat(900) } })
    const run = vi.fn(async (_args: unknown) => ({ status: 'ok' as const, text: JSON.stringify({ type: 'Robbery' }) }))
    await suggestMcdoType('u1', { store, run })
    const [args] = run.mock.calls[0] as unknown as [{ userContent: string; sentTexts: Record<string, string> }]
    const sent = JSON.parse(args.userContent)
    expect(sent.report.what).toHaveLength(SUGGEST_FIELD_MAX_CHARS)
    expect(sent.report.how).toHaveLength(SUGGEST_FIELD_MAX_CHARS)
    expect(sent.our_record.type).toHaveLength(SUGGEST_TYPE_MAX_CHARS)
    expect(args.sentTexts.why_text).toHaveLength(SUGGEST_FIELD_MAX_CHARS)
  })

  it('an emoji straddling the 4,000 boundary is dropped whole: the sent text is well-formed and no lone surrogate is escaped', async () => {
    const what = 'a'.repeat(SUGGEST_FIELD_MAX_CHARS - 1) + '\u{1F600}' + 'tail'
    const { args } = await reservedWith({ ...FACTS, what })
    const sent = JSON.parse(args.userContent).report.what as string
    expect(sent).toBe('a'.repeat(SUGGEST_FIELD_MAX_CHARS - 1))
    expect(sent.isWellFormed()).toBe(true)
    expect(args.userContent).not.toMatch(/\\ud[89ab]/i)
  })

  it('a whole emoji that fits at the boundary is kept; a lone surrogate inside the text is replaced, never escaped', async () => {
    const fits = 'a'.repeat(SUGGEST_FIELD_MAX_CHARS - 2) + '\u{1F600}' + 'tail'
    const { args } = await reservedWith({ ...FACTS, what: fits, why: 'x\ud800y' })
    const report = JSON.parse(args.userContent).report
    expect(report.what.endsWith('\u{1F600}')).toBe(true)
    expect(report.what).toHaveLength(SUGGEST_FIELD_MAX_CHARS)
    expect(report.why).toBe('x\ufffdy')
  })

  it('control characters other than newline and tab are stripped before clipping (so they neither inflate the request nor eat the budget)', async () => {
    const what = '\u0001'.repeat(5000) + 'real\r\u0000\u007f\ttext\nline'
    const { args } = await reservedWith({ ...FACTS, what, ourType: 'A\u0007B' })
    const sent = JSON.parse(args.userContent)
    expect(sent.report.what).toBe('real\ttext\nline')
    expect(sent.our_record.type).toBe('AB')
    expect(args.userContent).not.toMatch(/\\u00/)
    expect(JSON.parse(args.userContent).report.what).toBe(args.sentTexts.what_text)
  })

  it('the largest request a call can send never exceeds the length the estimate is priced on', () => {
    const biggest = {
      what: 'a'.repeat(SUGGEST_FIELD_MAX_CHARS), why: 'a'.repeat(SUGGEST_FIELD_MAX_CHARS), how: 'a'.repeat(SUGGEST_FIELD_MAX_CHARS),
      ourColour: 'orange', ourType: 'a'.repeat(SUGGEST_TYPE_MAX_CHARS),
    }
    expect(suggestionEstimateUsd(CHOICES)).toBeGreaterThanOrEqual(
      estimateRequestCostUsd(GRAMMAR_MODELS.uir, JSON.stringify({ report: { what: biggest.what, why: biggest.why, how: biggest.how }, our_record: { colour: biggest.ourColour, type: biggest.ourType }, choices_by_colour: CHOICES }).length),
    )
  })
})
