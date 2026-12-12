import { describe, it, expect } from 'vitest'
import { SWITCH_KEYS, type GrammarKind, type ReviewKind, type SwitchKey } from '../kinds'
import { CATEGORIES } from '../categories'
import { estimateCostUsd, estimateRequestCostUsd, GRAMMAR_MODELS, SYSTEM_PROMPT_TOKENS } from '../config'
import { modeAllows, parseMode, parseModeStrict, phtMonthUtcBounds } from '../modes'
import { textHash } from '../hash'

describe('kinds', () => {
  it('ships all seven switch keys even though only two are seeded yet (2c seeds the rest)', () => {
    expect(SWITCH_KEYS).toEqual([
      'ci_review', 'uir_review', 'ci_filing', 'uir_filing', 'ias_filing', 'inspection_filing', 'dar_filing',
    ])
  })
  it('GrammarKind has five members, ReviewKind is the CI/UIR subset', () => {
    const kinds: GrammarKind[] = ['ci', 'uir', 'ias', 'inspection', 'dar']
    const reviewKinds: ReviewKind[] = ['ci', 'uir']
    expect(kinds).toHaveLength(5)
    expect(reviewKinds).toHaveLength(2)
    const k: SwitchKey = 'dar_filing'
    expect(SWITCH_KEYS).toContain(k)
  })
})

describe('categories', () => {
  it('is the fixed six-value enum', () => {
    expect(CATEGORIES).toEqual(['spelling', 'grammar', 'punctuation_capitalisation', 'taglish_translation', 'word_choice', 'clarity'])
  })
})

describe('config', () => {
  it('defines a model for every one of the five kinds (D4, O9)', () => {
    expect(GRAMMAR_MODELS).toEqual({
      ci: 'claude-opus-5-5', uir: 'claude-sonnet-5',
      ias: 'claude-opus-5-5', inspection: 'claude-sonnet-5', dar: 'claude-sonnet-5',
    })
  })
  it('prices every usage bucket', () => {
    expect(estimateCostUsd('claude-sonnet-5', { input: 1_000_000, output: 1_000_000, cacheWrite: 0, cacheRead: 0 })).toBeCloseTo(12)
    expect(estimateCostUsd('claude-opus-5-5', { input: 0, output: 0, cacheWrite: 1_000_000, cacheRead: 1_000_000 })).toBeCloseTo(5.2)
  })
  it('estimateRequestCostUsd: system prompt at cache-write price + chars/3 input + chars/3*1.3+600 output, halved for batch', () => {
    const live = estimateRequestCostUsd('claude-sonnet-5', 300)
    const batch = estimateRequestCostUsd('claude-sonnet-5', 300, { batch: true })
    expect(live).toBeGreaterThan(0)
    expect(batch).toBeCloseTo(live * 0.5, 6)
    // Monotonic in sentChars — a regression that stops scaling with input size
    // would still pass a single-point assertion.
    expect(estimateRequestCostUsd('claude-sonnet-5', 3000)).toBeGreaterThan(live)
  })
  it('estimateRequestCostUsd never prices below what SYSTEM_PROMPT_TOKENS alone costs', () => {
    const floor = (SYSTEM_PROMPT_TOKENS / 1_000_000) * 2.5 // cache-write price, sonnet
    expect(estimateRequestCostUsd('claude-sonnet-5', 0)).toBeGreaterThanOrEqual(floor)
  })
  it('estimateRequestCostUsd covers the REAL bill measured by the live smoke (B18, 2026-10-01)', () => {
    // CI on Opus 5.5, 61 sent chars: the real usage the API billed.
    const measured = estimateCostUsd('claude-opus-5-5', { input: 119, output: 146, cacheWrite: 3315, cacheRead: 0 })
    expect(estimateRequestCostUsd(GRAMMAR_MODELS.ci, 61)).toBeGreaterThanOrEqual(measured)
  })
})

describe('modes', () => {
  it('off hides for everyone, pilot only for super admins, on for all', () => {
    expect(modeAllows('off', true)).toBe(false)
    expect(modeAllows('pilot', false)).toBe(false)
    expect(modeAllows('pilot', true)).toBe(true)
    expect(modeAllows('on', false)).toBe(true)
  })
  it('parseMode defaults unknown to off; strict returns null', () => {
    expect(parseMode('weird')).toBe('off')
    expect(parseModeStrict('weird')).toBeNull()
    expect(parseModeStrict('pilot')).toBe('pilot')
  })
  it('PHT month bounds: inclusive first-of-month, exclusive first-of-next, in UTC', () => {
    expect(phtMonthUtcBounds('2026-09-25')).toEqual({ fromUtc: '2026-08-31T16:00:00.000Z', toUtc: '2026-09-30T16:00:00.000Z' })
    expect(phtMonthUtcBounds('2026-12-01')).toEqual({ fromUtc: '2026-11-30T16:00:00.000Z', toUtc: '2026-12-31T16:00:00.000Z' })
  })
})

describe('textHash', () => {
  it('is sha256 hex of the exact text (matches Postgres encode(sha256(convert_to(t,\'UTF8\')),\'hex\'))', () => {
    expect(textHash('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    expect(textHash('abc ')).not.toBe(textHash('abc'))
    // Pinned value (computed independently with `shasum -a 256` over the UTF-8 bytes):
    // an astral/multi-byte regression (UTF-16 or Latin-1 hashing) changes it.
    expect(textHash('Nakita ñ 🚓')).toBe('56eed50e886bdc914ad7c281e886c69bd50df05898c8f2b7f7f7e970c5cac99d')
  })
})
