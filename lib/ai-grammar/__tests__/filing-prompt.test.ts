import { describe, it, expect } from 'vitest'
import {
  validateFilingOutput, buildFilingUserContent, filingOutputSchema, filingSystemPrompt,
} from '../filing-prompt'
import { SYSTEM_PROMPT } from '../prompt'
import { ENVELOPE_CHARS_PER_SEGMENT } from '../filing'
import { GRAMMAR_MODELS, MAX_FILING_SEGMENTS, SYSTEM_PROMPT_TOKENS, estimateCostUsd, estimateRequestCostUsd } from '../config'

describe('validateFilingOutput', () => {
  const sent = [{ key: 'what_text', text: 'guard seen asleep' }, { key: 'how_text', text: 'nag roving' }]

  it('accepts a changed field with non-empty categories', () => {
    const out = validateFilingOutput({
      segments: [
        { key: 'what_text', text: 'The guard was seen sleeping.', categories: ['grammar'] },
        { key: 'how_text', text: 'nag roving', categories: [] },
      ],
    }, sent)
    expect('error' in out).toBe(false)
  })

  it('changed field with empty categories -> kept, categories inferred (no whole-output rejection)', () => {
    const out = validateFilingOutput({
      segments: [
        { key: 'what_text', text: 'The guard was seen sleeping.', categories: [] },
        { key: 'how_text', text: 'nag roving', categories: [] },
      ],
    }, sent)
    expect(out).toEqual({ segments: [
      { key: 'what_text', text: 'The guard was seen sleeping.', categories: ['grammar'] },
      { key: 'how_text', text: 'nag roving', categories: [] },
    ] })
  })

  it('case / punctuation-only change with empty categories -> inferred punctuation_capitalisation', () => {
    const out = validateFilingOutput({
      segments: [
        { key: 'what_text', text: 'Guard seen asleep.', categories: [] },
        { key: 'how_text', text: 'nag roving', categories: [] },
      ],
    }, sent)
    expect(out).toMatchObject({ segments: [{ key: 'what_text', categories: ['punctuation_capitalisation'] }, { key: 'how_text' }] })
  })

  it('unchanged field with non-empty categories -> unchanged, categories dropped (no whole-output rejection)', () => {
    const out = validateFilingOutput({
      segments: [
        { key: 'what_text', text: 'guard seen asleep', categories: ['spelling'] },
        { key: 'how_text', text: 'nag roving', categories: [] },
      ],
    }, sent)
    expect(out).toEqual({ segments: [
      { key: 'what_text', text: 'guard seen asleep', categories: [] },
      { key: 'how_text', text: 'nag roving', categories: [] },
    ] })
  })

  it('rejects a key the model was not sent', () => {
    const out = validateFilingOutput({
      segments: [{ key: 'why_text', text: 'x', categories: [] }],
    }, sent)
    expect(out).toMatchObject({ error: expect.stringContaining('why_text') })
  })

  it('rejects a missing key (partial key set)', () => {
    const out = validateFilingOutput({
      segments: [{ key: 'what_text', text: 'guard seen asleep', categories: [] }],
    }, sent)
    expect(out).toMatchObject({ error: expect.stringContaining('key set') })
  })

  it('rejects an invalid category value', () => {
    const out = validateFilingOutput({
      segments: [
        { key: 'what_text', text: 'x', categories: ['not_a_real_category'] },
        { key: 'how_text', text: 'nag roving', categories: [] },
      ],
    }, sent)
    expect(out).toMatchObject({ error: expect.stringContaining('categories') })
  })
})

// Mirrors prompt.test.ts "whitespace is not a change": the shared SYSTEM_PROMPT (rule 8) tells the model whitespace
// is not a change, and filing narratives are persisted untrimmed.
// MUTATION: compare strictly (`text !== sent`) in validateFilingOutput -> the first three go red.
describe('validateFilingOutput — whitespace is not a change', () => {
  const run = (original: string, text: string, categories: string[]) =>
    validateFilingOutput({ segments: [{ key: 'what_text', text, categories }] }, [{ key: 'what_text', text: original }])
  const unchanged = (original: string) => ({ segments: [{ key: 'what_text', text: original, categories: [] }] })

  it('trailing spaces / newline on the sent field, model trims it, [] -> unchanged, sent text kept', () => {
    expect(run('SG Juan Dela Cruz  \n', 'SG Juan Dela Cruz', [])).toEqual(unchanged('SG Juan Dela Cruz  \n'))
  })
  it('double internal space / tab run collapses', () => {
    expect(run('SG Juan  Dela\t\tCruz', 'SG Juan Dela Cruz', [])).toEqual(unchanged('SG Juan  Dela\t\tCruz'))
  })
  it('a whitespace-only difference with categories sent -> unchanged, categories dropped', () => {
    expect(run('SG Juan Dela Cruz  ', 'SG Juan Dela Cruz', ['spelling'])).toEqual(unchanged('SG Juan Dela Cruz  '))
  })
  it('NBSP / thin space in the sent field echoed as a plain space, [] -> unchanged', () => {
    expect(run('SG\u00a0Juan', 'SG Juan', [])).toEqual(unchanged('SG\u00a0Juan'))
    expect(run('SG\u2009Juan\u3000Cruz', 'SG Juan Cruz', [])).toEqual(unchanged('SG\u2009Juan\u3000Cruz'))
  })
  it('the hard failures stay hard (empty text, bad category, unknown key)', () => {
    expect(run('SG Juan', '  ', [])).toEqual({ error: 'Empty text for what_text' })
    expect(run('SG Juan', 'x', ['nope'])).toMatchObject({ error: expect.stringContaining('categories') })
    expect(validateFilingOutput({ segments: [{ key: 'zzz', text: 'x', categories: [] }] }, [{ key: 'what_text', text: 'x' }]))
      .toMatchObject({ error: expect.stringContaining('zzz') })
  })
})

describe('validateFilingOutput — blank text (2d, Codex #6)', () => {
  const sent = [{ key: 'what_text', text: 'guard seen sleep' }]
  it('refuses an empty replacement', () => {
    expect(validateFilingOutput({ segments: [{ key: 'what_text', text: '', categories: ['grammar'] }] }, sent))
      .toEqual({ error: 'Empty text for what_text' })
  })
  it('refuses a whitespace-only replacement', () => {
    expect(validateFilingOutput({ segments: [{ key: 'what_text', text: ' \n\t', categories: ['grammar'] }] }, sent))
      .toEqual({ error: 'Empty text for what_text' })
  })
})

describe('buildFilingUserContent', () => {
  it('omits categories from what is sent (the model produces them, not the caller)', () => {
    const json = buildFilingUserContent([{ key: 'notes:DS-1', text: 'x' }])
    expect(JSON.parse(json)).toEqual({ segments: [{ key: 'notes:DS-1', text: 'x' }] })
  })
})

describe('filingOutputSchema', () => {
  it('names the six fixed categories', () => {
    const schema = filingOutputSchema() as any
    expect(schema.properties.segments.items.properties.categories.items.enum).toEqual([
      'spelling', 'grammar', 'punctuation_capitalisation', 'taglish_translation', 'word_choice', 'clarity',
    ])
  })
})

describe('filingSystemPrompt', () => {
  it('is the review SYSTEM_PROMPT plus a report-type label', () => {
    const p = filingSystemPrompt('ias')
    expect(p.startsWith(SYSTEM_PROMPT)).toBe(true)
    expect(p).toContain('Incident Assessment Sheet')
  })
})

// The estimator must never price a filing call BELOW what it really bills.
// The review system block (prompt + examples + review schema) was measured at
// 3,315 cache-write tokens on CI/Opus (2,637 on UIR/Sonnet) in the 2b live
// smoke. The filing system block is the same prompt + a label with a DIFFERENT
// output schema, so the conservative bill below uses the full measured 3,315
// for the prompt side PLUS the whole filing schema (JSON length / 3) as extra
// cache-write tokens — i.e. it assumes the filing schema is billed on top of
// the review block, not instead of it.
describe('estimateRequestCostUsd covers a conservative computed filing bill', () => {
  const MEASURED_REVIEW_BLOCK_TOKENS = 3315
  const schemaTokens = Math.ceil(JSON.stringify(filingOutputSchema()).length / 3)
  const labelTokens = Math.ceil(filingSystemPrompt('ias').length - SYSTEM_PROMPT.length) // chars ≈ upper bound on tokens

  function computedBill(model: string, sentChars: number, segments: number) {
    const sentTokens = Math.ceil(sentChars / 3)
    // key + JSON envelope per segment, in both the request and the response.
    const envelope = segments * 25
    return estimateCostUsd(model, {
      input: sentTokens + envelope,
      // output echoes every segment (all rewritten ~15% longer — real
      // rewrites run ~1.0-1.1x; the estimator's own 1.3x is a ceiling that
      // would be double-counted if the bill used it too) + category arrays +
      // a thinking allowance. NOTE: with output also at 1.3x the estimator
      // undercounts by ~0.5% at 60k chars / 12 segments (the per-segment JSON
      // envelope, ~1k tokens) — reported to the owner, not hidden here.
      output: Math.ceil(sentTokens * 1.15) + envelope + segments * 10 + 400,
      cacheWrite: MEASURED_REVIEW_BLOCK_TOKENS + schemaTokens + labelTokens,
      cacheRead: 0,
    })
  }

  it('the 4000-token floor really does clear the measured block + the filing schema', () => {
    expect(MEASURED_REVIEW_BLOCK_TOKENS + schemaTokens + labelTokens).toBeLessThanOrEqual(SYSTEM_PROMPT_TOKENS)
  })

  for (const kind of ['ci', 'uir', 'ias', 'inspection', 'dar'] as const) {
    for (const [chars, segments] of [[60, 1], [800, 3], [6000, 6], [60000, 12]] as const) {
      it(`${kind} (${GRAMMAR_MODELS[kind]}) ${chars} chars / ${segments} segments`, () => {
        const model = GRAMMAR_MODELS[kind]
        expect(estimateRequestCostUsd(model, chars)).toBeGreaterThanOrEqual(computedBill(model, chars, segments))
      })
    }
  }
})

// The reserve estimate actually used by checkFilingGrammar: sent chars plus the
// per-segment JSON envelope. Bill uses the estimator's own 1.3x output ratio.
describe('filing reserve estimate (with envelope allowance) never undercounts', () => {
  const schemaTokens = Math.ceil(JSON.stringify(filingOutputSchema()).length / 3)
  const labelTokens = filingSystemPrompt('ias').length - SYSTEM_PROMPT.length
  function bill(model: string, sentChars: number, segments: number) {
    const sentTokens = Math.ceil(sentChars / 3)
    return estimateCostUsd(model, {
      input: sentTokens + segments * 25,
      output: Math.ceil(sentTokens * 1.3) + segments * 40 + 400,
      cacheWrite: 3315 + schemaTokens + labelTokens,
      cacheRead: 0,
    })
  }
  for (const kind of ['ci', 'uir', 'ias', 'inspection', 'dar'] as const) {
    for (const [chars, segments] of [[100 * MAX_FILING_SEGMENTS, MAX_FILING_SEGMENTS], [60000, 12], [800, 3]] as const) {
      it(`${kind} ${chars} chars / ${segments} segments`, () => {
        const model = GRAMMAR_MODELS[kind]
        const est = estimateRequestCostUsd(model, chars + ENVELOPE_CHARS_PER_SEGMENT * segments)
        expect(est).toBeGreaterThanOrEqual(bill(model, chars, segments))
      })
    }
  }
})
