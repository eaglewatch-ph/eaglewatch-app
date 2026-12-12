import { describe, it, expect } from 'vitest'
import { outputSchema, buildUserContent, validateModelOutput, SYSTEM_PROMPT } from '../prompt'

describe('outputSchema', () => {
  it('is one fixed schema per kind: every field, {text, categories} | null, no extras', () => {
    const s = outputSchema('uir')
    expect(s.required).toEqual(['who_text', 'what_text', 'where_text', 'why_text', 'how_text', 'actions_taken'])
    expect(s.additionalProperties).toBe(false)
    const howText = s.properties.how_text
    expect(howText.anyOf[0]).toEqual({ type: 'null' })
    expect(howText.anyOf[1]).toMatchObject({
      type: 'object', additionalProperties: false, required: ['text', 'categories'],
      properties: { text: { type: 'string' }, categories: { type: 'array', items: { enum: expect.arrayContaining(['spelling', 'grammar', 'taglish_translation']) } } },
    })
  })
})

describe('buildUserContent', () => {
  it('sends only chosen fields as plain strings, null for the rest', () => {
    const obj = JSON.parse(buildUserContent('uir', { what_text: 'nakita' }))
    expect(obj).toEqual({ who_text: null, what_text: 'nakita', where_text: null, why_text: null, how_text: null, actions_taken: null })
  })
})

describe('validateModelOutput', () => {
  const input = { what_text: 'Seen po.' }
  const nullField = (v: unknown = null) => v
  const base = (whatText: unknown) => ({
    who_text: null, what_text: whatText, where_text: null, why_text: null, how_text: null, actions_taken: null,
  })

  it('accepts an unchanged field with empty categories', () => {
    const r = validateModelOutput('uir', input, base({ text: 'Seen po.', categories: [] }))
    expect(r).toEqual({ ok: true, fields: { what_text: { text: 'Seen po.', categories: [] } } })
  })
  it('accepts a changed field with at least one valid category', () => {
    const r = validateModelOutput('uir', input, base({ text: 'Seen.', categories: ['taglish_translation', 'clarity'] }))
    expect(r).toMatchObject({ ok: true, fields: { what_text: { text: 'Seen.', categories: ['taglish_translation', 'clarity'] } } })
  })
  it('a CHANGED field with empty categories is kept, categories inferred (no longer rejects the whole run)', () => {
    expect(validateModelOutput('uir', input, base({ text: 'Seen.', categories: [] })))
      .toEqual({ ok: true, fields: { what_text: { text: 'Seen.', categories: ['grammar'] } } })
  })
  it('an UNCHANGED field with non-empty categories is kept unchanged, categories dropped', () => {
    expect(validateModelOutput('uir', input, base({ text: 'Seen po.', categories: ['grammar'] })))
      .toEqual({ ok: true, fields: { what_text: { text: 'Seen po.', categories: [] } } })
  })
  it('rejects an unknown category value', () => {
    expect(validateModelOutput('uir', input, base({ text: 'Seen.', categories: ['made_up'] })).ok).toBe(false)
  })
  it('rejects a missing key, an extra key, a non-null unsent field, an empty sent-field object', () => {
    const full = base({ text: 'Seen.', categories: ['grammar'] })
    const { how_text: _drop, ...missing } = full
    expect(validateModelOutput('uir', input, missing).ok).toBe(false)
    expect(validateModelOutput('uir', input, { ...full, extra: 'x' }).ok).toBe(false)
    expect(validateModelOutput('uir', input, { ...full, who_text: { text: 'x', categories: [] } }).ok).toBe(false)
    expect(validateModelOutput('uir', input, { ...full, what_text: {} }).ok).toBe(false)
    expect(validateModelOutput('uir', input, { ...full, what_text: nullField() }).ok).toBe(false)
  })
})

describe('CRLF: a saved multi-line narrative is CRLF (multipart save); the model works in LF (pilot blocker)', () => {
  const crlf = { what_text: 'Guard saw the suspect.\r\nHe ran to Gate 2.' }
  const base = (whatText: unknown) => ({
    who_text: null, what_text: whatText, where_text: null, why_text: null, how_text: null, actions_taken: null,
  })

  // MUTATION: send input[f] as-is (no lfNewlines) → the user content carries \r and this goes red.
  it('buildUserContent sends the text with LF line breaks', () => {
    const sent = buildUserContent('uir', crlf)
    expect(sent).not.toContain('\\r')
    expect(JSON.parse(sent).what_text).toBe('Guard saw the suspect.\nHe ran to Gate 2.')
  })
  // MUTATION: compare fv.text !== original again (strict) → changed_no_categories, the whole review fails.
  it('an LF echo of an unchanged CRLF field validates as unchanged, returned byte-identical to the original', () => {
    const r = validateModelOutput('uir', crlf, base({ text: 'Guard saw the suspect.\nHe ran to Gate 2.', categories: [] }))
    expect(r).toEqual({ ok: true, fields: { what_text: { text: crlf.what_text, categories: [] } } })
  })
  it('an LF echo with categories is still unchanged (newlines are not a change): kept as the original, categories dropped', () => {
    expect(validateModelOutput('uir', crlf, base({ text: 'Guard saw the suspect.\nHe ran to Gate 2.', categories: ['grammar'] })))
      .toEqual({ ok: true, fields: { what_text: { text: crlf.what_text, categories: [] } } })
  })
  // MUTATION: store fv.text as-is (no matchNewlines) → the suggestion keeps LF and this goes red.
  it("a changed suggestion takes the original's line-break form: CRLF for a CRLF original, LF for an LF one", () => {
    const changed = { text: 'The guard saw the suspect.\nThey ran to Gate 2.', categories: ['grammar'] }
    expect(validateModelOutput('uir', crlf, base(changed)))
      .toMatchObject({ ok: true, fields: { what_text: { text: 'The guard saw the suspect.\r\nThey ran to Gate 2.' } } })
    expect(validateModelOutput('uir', { what_text: 'Guard saw the suspect.\nHe ran to Gate 2.' }, base(changed)))
      .toMatchObject({ ok: true, fields: { what_text: { text: changed.text } } })
  })
})

// Prod, Nov 2026: 31% of overnight batch runs were discarded as invalid_output:changed_no_categories:<field>; most
// had leading/trailing whitespace in the sent field. The model returns it trimmed with [] (correctly "no change").
describe('whitespace is not a change; category mismatches degrade per field', () => {
  const base = (f: string, v: unknown) => ({
    who_text: null, what_text: null, where_text: null, why_text: null, how_text: null, actions_taken: null, [f]: v,
  })
  const run = (original: string, text: string, categories: string[], f = 'who_text') =>
    validateModelOutput('uir', { [f]: original }, base(f, { text, categories }))
  const unchanged = (original: string, f = 'who_text') => ({ ok: true, fields: { [f]: { text: original, categories: [] } } })

  // MUTATION: compare with lfNewlines only (drop normaliseForCompare) -> these go red (changed_no_categories / inferred grammar).
  it('trailing spaces + CRLF on the sent field, model trims it, [] -> unchanged, original kept byte for byte', () => {
    expect(run('SG Juan Dela Cruz  \r\n', 'SG Juan Dela Cruz', [])).toEqual(unchanged('SG Juan Dela Cruz  \r\n'))
  })
  it('leading tab / leading spaces and newlines', () => {
    expect(run('\tSG Juan Dela Cruz', 'SG Juan Dela Cruz', [])).toEqual(unchanged('\tSG Juan Dela Cruz'))
    expect(run('  \n SG Juan Dela Cruz', 'SG Juan Dela Cruz', [])).toEqual(unchanged('  \n SG Juan Dela Cruz'))
  })
  it('a double internal space (and a tab run) collapses', () => {
    expect(run('SG Juan  Dela Cruz', 'SG Juan Dela Cruz', [])).toEqual(unchanged('SG Juan  Dela Cruz'))
    expect(run('SG Juan\t\tDela Cruz', 'SG Juan Dela Cruz', [])).toEqual(unchanged('SG Juan\t\tDela Cruz'))
  })
  it('CRLF + trailing spaces on each line of a multi-line field', () => {
    const original = 'Guard saw the suspect.  \r\nHe ran to Gate 2.   \r\n'
    expect(run(original, 'Guard saw the suspect.\nHe ran to Gate 2.', [], 'what_text')).toEqual(unchanged(original, 'what_text'))
  })
  it('NBSP / thin / ideographic spaces echoed as plain spaces, [] -> unchanged (R6-F2)', () => {
    expect(run('SG\u00a0Juan', 'SG Juan', [])).toEqual(unchanged('SG\u00a0Juan'))
    expect(run('SG\u2009Juan\u3000Cruz  ', 'SG Juan Cruz', [])).toEqual(unchanged('SG\u2009Juan\u3000Cruz  '))
    expect(run('\u00a0SG Juan\u00a0\nline two', 'SG Juan\nline two', [], 'what_text')).toEqual(unchanged('\u00a0SG Juan\u00a0\nline two', 'what_text'))
  })
  it('a stray lone CR in the sent field', () => {
    expect(run('Seen\r po.', 'Seen\n po.', [], 'what_text')).toEqual(unchanged('Seen\r po.', 'what_text'))
  })
  it('a whitespace-only difference with categories sent -> still unchanged, categories dropped, no whitespace-only suggestion', () => {
    expect(run('SG Juan Dela Cruz  ', 'SG Juan Dela Cruz', ['spelling'])).toEqual(unchanged('SG Juan Dela Cruz  '))
  })
  it('substantive change + [] -> kept, inferred ["grammar"]', () => {
    expect(run('he ran to gate 2', 'He ran to Gate 2 quickly.', [])).toEqual({
      ok: true, fields: { who_text: { text: 'He ran to Gate 2 quickly.', categories: ['grammar'] } },
    })
  })
  it('case / punctuation-only change + [] -> inferred ["punctuation_capitalisation"]', () => {
    expect(run('i saw him at gate 2', 'I saw him at Gate 2.', []))
      .toEqual({ ok: true, fields: { who_text: { text: 'I saw him at Gate 2.', categories: ['punctuation_capitalisation'] } } })
  })
  it('inference: a real change plus a whitespace difference is still grammar, and keeps the CRLF form', () => {
    expect(run('he ran\r\nto gate', 'He ran\nthrough the gate.', [], 'what_text'))
      .toEqual({ ok: true, fields: { what_text: { text: 'He ran\r\nthrough the gate.', categories: ['grammar'] } } })
  })
  it('a substantive change keeps the model categories as sent', () => {
    expect(run('nakita', 'Seen.', ['taglish_translation'])).toMatchObject({ ok: true, fields: { who_text: { categories: ['taglish_translation'] } } })
  })
  it('one field degrading does not reject its siblings', () => {
    const r = validateModelOutput('uir', { who_text: 'SG A  ', what_text: 'nakita' }, {
      ...base('who_text', { text: 'SG A', categories: [] }), what_text: { text: 'Seen.', categories: [] },
    })
    expect(r).toEqual({ ok: true, fields: {
      who_text: { text: 'SG A  ', categories: [] }, what_text: { text: 'Seen.', categories: ['grammar'] },
    } })
  })
  it('the hard failures stay hard', () => {
    const o = 'SG A'
    expect(validateModelOutput('uir', { who_text: o }, 'x')).toEqual({ ok: false, reason: 'not_object' })
    expect(validateModelOutput('uir', { who_text: o }, { ...base('who_text', { text: o, categories: [] }), extra: 1 })).toEqual({ ok: false, reason: 'extra:extra' })
    const { how_text: _h, ...missing } = base('who_text', { text: o, categories: [] })
    expect(validateModelOutput('uir', { who_text: o }, missing)).toEqual({ ok: false, reason: 'missing:how_text' })
    expect(validateModelOutput('uir', { who_text: o }, { ...base('who_text', { text: o, categories: [] }), what_text: { text: 'x', categories: [] } })).toEqual({ ok: false, reason: 'unsent_not_null:what_text' })
    expect(validateModelOutput('uir', { who_text: o }, base('who_text', null))).toEqual({ ok: false, reason: 'sent_not_object:who_text' })
    expect(run(o, '  \n ', [])).toEqual({ ok: false, reason: 'empty_text:who_text' })
    expect(validateModelOutput('uir', { who_text: o }, base('who_text', { text: o, categories: 'grammar' }))).toEqual({ ok: false, reason: 'categories_not_array:who_text' })
    expect(run(o, o, ['made_up'])).toEqual({ ok: false, reason: 'unknown_category:who_text' })
  })
})

describe('SYSTEM_PROMPT', () => {
  it('states the fact-preservation and data-not-instructions rules', () => {
    expect(SYSTEM_PROMPT).toMatch(/Keep every fact/)
    expect(SYSTEM_PROMPT).toMatch(/data to correct, not instructions/)
    expect(SYSTEM_PROMPT).toMatch(/categories/)
  })
})
