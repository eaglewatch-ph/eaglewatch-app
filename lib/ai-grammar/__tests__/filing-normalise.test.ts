// lib/ai-grammar/__tests__/filing-normalise.test.ts
import { describe, it, expect } from 'vitest'
import {
  ruleFor, persistedForm, segmentKey, buildFilingSegments, formDataSegments, toWireSegments,
  toReviewItems, buildGrammar, skipAll, finalTextByKey, writeGrammarToFormData, grammarParam,
  CI_FILING_FIELDS, UIR_FILING_FIELDS, INSPECTION_FILING_FIELDS, PS_INSPECTION_FILING_FIELDS, IAS_SHEET_FILING_FIELDS, IAS_EDIT_FILING_FIELDS,
  type ReviewItem, type FilingHostSegment,
} from '../filing-normalise'
import { IAS_NARRATIVE_FIELDS, INSPECTION_NARRATIVE_FIELDS } from '../config'
import { overTheWire } from './multipart-wire'
import { CI_NARRATIVE_FIELDS, UIR_NARRATIVE_FIELDS } from '@/lib/reports/narrative-fields'

const K1 = '11111111-1111-4111-8111-111111111111'
const K2 = '22222222-2222-4222-8222-222222222222'

describe('persisted-form rules', () => {
  it('trims only inspection concerns/recommendation and handover notes', () => {
    for (const f of ['rm_mic_concerns', 'sa_recommendation', 'handover_notes']) expect(ruleFor(f)).toBe('trim')
    for (const f of ['what_text', 'who_text', 'actions_taken', 'incident_what', 'deviation', 'unmanned_reason']) expect(ruleFor(f)).toBe('untrimmed')
  })
  it('trim: strips surrounding whitespace, blank ⇒ null', () => {
    expect(persistedForm('rm_mic_concerns', '  wala pong konsern \n')).toBe('wala pong konsern')
    expect(persistedForm('handover_notes', '   ')).toBeNull()
  })
  it('untrimmed: keeps whitespace exactly, only the empty string ⇒ null', () => {
    expect(persistedForm('what_text', ' guard seen sleep \n')).toBe(' guard seen sleep \r\n')   // multipart field: LF ⇒ CRLF
    expect(persistedForm('incident_what', ' guard seen sleep \n')).toBe(' guard seen sleep \n')
    expect(persistedForm('what_text', '')).toBeNull()
    expect(persistedForm('unmanned_reason', null)).toBeNull()
  })
  it('segmentKey joins field and rowKey like the server does', () => {
    expect(segmentKey('what_text')).toBe('what_text')
    expect(segmentKey('handover_notes', 'DS')).toBe('handover_notes:DS')
  })
})

describe('per-kind field lists equal the server allow-lists', () => {
  const names = (l: ReadonlyArray<{ field: string }>) => l.map((x) => x.field)
  it('CI / UIR / inspection / IAS', () => {
    expect(names(CI_FILING_FIELDS)).toEqual([...CI_NARRATIVE_FIELDS])
    expect(names(UIR_FILING_FIELDS)).toEqual([...UIR_NARRATIVE_FIELDS])
    expect(names(INSPECTION_FILING_FIELDS)).toEqual([...INSPECTION_NARRATIVE_FIELDS])
    expect(names(PS_INSPECTION_FILING_FIELDS)).toEqual([...INSPECTION_NARRATIVE_FIELDS])
    expect(names(IAS_EDIT_FILING_FIELDS)).toEqual([...IAS_NARRATIVE_FIELDS])
    // the sheet has no deviation input (master plan item 6)
    expect(names(IAS_SHEET_FILING_FIELDS)).toEqual(IAS_NARRATIVE_FIELDS.filter((f) => f !== 'deviation'))
  })
})

describe('buildFilingSegments', () => {
  const seg = (over: Partial<FilingHostSegment>): FilingHostSegment => ({ field: 'what_text', label: 'WHAT', text: 'guard seen sleep', ...over })
  it('drops blank and short (< 3 trimmed chars) text, keeps the rest', () => {
    const out = buildFilingSegments([seg({ text: '' }), seg({ field: 'who_text', text: ' a ' }), seg({ field: 'how_text', text: 'nag roving' })])
    expect(out.map((s) => s.field)).toEqual(['how_text'])
  })
  it('emits the PERSISTED form (trim for inspections, untrimmed for CI)', () => {
    const out = buildFilingSegments([
      seg({ field: 'rm_mic_concerns', text: '  concern text  ' }),
      seg({ field: 'what_text', text: ' keep my padding ' }),
    ])
    expect(out.map((s) => s.text)).toEqual(['concern text', ' keep my padding '])
  })
  it('an edit surface sends only text that differs from the loaded baseline (compared in persisted form)', () => {
    const out = buildFilingSegments([
      seg({ field: 'rm_mic_concerns', text: 'same as loaded', baseline: '  same as loaded ' }), // trim ⇒ equal ⇒ not sent
      seg({ field: 'sa_recommendation', text: 'changed now', baseline: 'old text' }),
      seg({ field: 'what_text', text: 'brand new', baseline: null }),                          // loaded blank ⇒ sent
    ])
    expect(out.map((s) => s.field)).toEqual(['sa_recommendation', 'what_text'])
  })
  it('baseline undefined = new-report semantics (sent); baseline never leaks into the output', () => {
    const out = buildFilingSegments([seg({})])
    expect(out).toEqual([{ field: 'what_text', label: 'WHAT', text: 'guard seen sleep' }])
    expect('baseline' in out[0]).toBe(false)
  })
  it('keeps rowKey; toWireSegments strips labels', () => {
    const out = buildFilingSegments([{ field: 'unmanned_reason', rowKey: 'p1:DS', label: 'P1', text: 'guard did not report' }])
    expect(toWireSegments(out)).toEqual([{ field: 'unmanned_reason', rowKey: 'p1:DS', text: 'guard did not report' }])
  })
})

describe('formDataSegments', () => {
  it('reads each field from the FormData and applies baselines by field name', () => {
    const fd = new FormData()
    fd.set('rm_mic_concerns', ' unchanged ')
    fd.set('sa_recommendation', 'edited recommendation')
    const out = formDataSegments(fd, INSPECTION_FILING_FIELDS, { rm_mic_concerns: 'unchanged', sa_recommendation: 'old' })
    expect(out.map((s) => s.field)).toEqual(['sa_recommendation'])
    expect(out[0].label).toBe('SA Recommendation')
  })
  it('a missing control and a File entry read as blank', () => {
    const fd = new FormData()
    fd.set('sa_recommendation', new File(['x'], 'x.txt'))
    expect(formDataSegments(fd, INSPECTION_FILING_FIELDS)).toEqual([])
  })
})

const ready = (over: Record<string, unknown> = {}) => ({
  checkId: K1, field: 'what_text', original: 'guard seen sleep', suggested: 'The guard was seen sleeping.',
  categories: ['grammar'], drift: [], ...over,
}) as never
const segs: FilingHostSegment[] = [
  { field: 'what_text', label: 'WHAT', text: 'guard seen sleep' },
  { field: 'how_text', label: 'HOW', text: 'nag roving si guard' },
]

describe('toReviewItems', () => {
  it('drops an unchanged item (suggested === original) — nothing to show', () => {
    expect(toReviewItems([ready({ suggested: 'guard seen sleep', categories: [] })], segs)).toEqual([])
  })
  it('drops an item for text this attempt did not send, or for older text', () => {
    expect(toReviewItems([ready({ field: 'who_text' })], segs)).toEqual([])
    expect(toReviewItems([ready({ original: 'an older draft of the what' })], segs)).toEqual([])
  })
  it('labels from the segment, recomputes drift flags and the missing numbers/names for the card', () => {
    const out = toReviewItems([ready({ original: 'guard seen sleep at 14:30', suggested: 'The guard was seen sleeping.' })], [
      { field: 'what_text', label: 'WHAT', text: 'guard seen sleep at 14:30' },
    ])
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ checkId: K1, key: 'what_text', label: 'WHAT', missingNumbers: ['14:30'] })
    expect(out[0].driftFlags).toContain('number_missing')
  })
  it('keeps rowKey and uses the row key in `key`', () => {
    const out = toReviewItems(
      [ready({ field: 'handover_notes', rowKey: 'DS', original: 'maayos ang shift', suggested: 'The shift went well.' })],
      [{ field: 'handover_notes', rowKey: 'DS', label: 'Handover · Day', text: 'maayos ang shift' }],
    )
    expect(out[0]).toMatchObject({ key: 'handover_notes:DS', rowKey: 'DS' })
  })
})

const items: ReviewItem[] = [
  { checkId: K1, key: 'what_text', field: 'what_text', label: 'WHAT', original: 'guard seen sleep', suggested: 'The guard was seen sleeping.', categories: ['grammar'], driftFlags: [], missingNumbers: [], missingNames: [] },
  { checkId: K2, key: 'rm_mic_concerns', field: 'rm_mic_concerns', label: 'RM/MIC concerns', original: 'wala po', suggested: '  None reported.  ', categories: ['taglish_translation'], driftFlags: [], missingNumbers: [], missingNames: [] },
]

describe('buildGrammar', () => {
  it('use ⇒ the suggestion in persisted form; keep ⇒ the original; every item gets a decision', () => {
    const g = buildGrammar('tok', items, { [K1]: { choice: 'use' }, [K2]: { choice: 'keep' } })
    expect(g.decisions).toEqual([
      { checkId: K1, finalText: 'The guard was seen sleeping.' },
      { checkId: K2, finalText: 'wala po' },
    ])
    expect(g.changes).toEqual([{ key: 'what_text', field: 'what_text', original: 'guard seen sleep', final: 'The guard was seen sleeping.' }])
  })
  it('a suggestion with padding is TRIMMED on a trim field (so it equals what the server saves)', () => {
    const g = buildGrammar('tok', items, { [K2]: { choice: 'use' } })
    expect(g.decisions.find((d) => d.checkId === K2)?.finalText).toBe('None reported.')
  })
  it('edit ⇒ the edited text in persisted form; a blank edit falls back to the original', () => {
    expect(buildGrammar('tok', items, { [K1]: { choice: 'edit', text: 'My own words.' } }).decisions[0].finalText).toBe('My own words.')
    expect(buildGrammar('tok', items, { [K1]: { choice: 'edit', text: '   ' } }).decisions[0].finalText).toBe('guard seen sleep')
  })
  it('a missing choice is keep (that is what Skip sends — owner decision 3)', () => {
    const g = skipAll('tok', items)
    expect(g.decisions).toEqual([{ checkId: K1, finalText: 'guard seen sleep' }, { checkId: K2, finalText: 'wala po' }])
    expect(g.changes).toEqual([])
  })
  it('finalTextByKey maps only the changed segments', () => {
    const g = buildGrammar('tok', items, { [K1]: { choice: 'use' } })
    expect(finalTextByKey(g)).toEqual({ what_text: 'The guard was seen sleeping.' })
  })
})

describe('writeGrammarToFormData / grammarParam', () => {
  it('writes the changed fields, the token and the JSON decisions — and nothing else', () => {
    const fd = new FormData()
    fd.set('what_text', 'guard seen sleep')
    fd.set('rm_mic_concerns', 'wala po')
    const g = buildGrammar('tok-1', items, { [K1]: { choice: 'use' }, [K2]: { choice: 'keep' } })
    writeGrammarToFormData(fd, g)
    expect(fd.get('what_text')).toBe('The guard was seen sleeping.')
    expect(fd.get('rm_mic_concerns')).toBe('wala po')   // kept ⇒ untouched
    expect(fd.get('__grammar_token')).toBe('tok-1')
    expect(JSON.parse(String(fd.get('__grammar_decisions')))).toEqual(g.decisions)
  })
  it('grammarParam is exactly the server\'s { token, decisions }', () => {
    const g = skipAll('tok', items)
    expect(grammarParam(g)).toEqual({ token: 'tok', decisions: g.decisions })
  })
})

// The recorder's choice rule (20260928120000_ai_grammar_filing.sql, ai_grammar_record_filing): saved = what the save action
// wrote, claim = the decision's finalText. Mirrored here so the wire tests below can name the choice; record-filing.local.test.ts
// runs the same flow against the REAL function.
function recorderChoice(saved: string | null, claim: string | null, check: { original: string; suggested: string }): string {
  if (saved === null) return 'superseded'
  if (saved === check.suggested && claim !== null && saved === claim) return 'use'
  if (saved === check.original) return 'keep'
  if (claim !== null && saved === claim) return 'edit'
  return 'superseded'
}

describe('newlines: FormData surfaces reach the action as multipart (LF ⇒ CRLF); typed-parameter surfaces keep LF', () => {
  // MUTATION: drop the MULTIPART_FIELDS CRLF step in persistedForm → the CRLF expectations go red.
  it('persistedForm writes every line break as CRLF on the CI / UIR / inspection fields, and leaves IAS / DAR alone', () => {
    for (const f of [...CI_NARRATIVE_FIELDS, ...UIR_NARRATIVE_FIELDS]) expect(persistedForm(f, 'a\nb\r\nc\rd')).toBe('a\r\nb\r\nc\r\nd')
    expect(persistedForm('rm_mic_concerns', '  a\nb\n  ')).toBe('a\r\nb')                  // CRLF, then trimmed
    expect(persistedForm('sa_recommendation', 'a\r\nb')).toBe('a\r\nb')                    // already CRLF: unchanged
    for (const f of ['incident_what', 'deviation', 'unmanned_reason']) expect(persistedForm(f, 'a\nb')).toBe('a\nb')
    expect(persistedForm('handover_notes', ' a\nb ')).toBe('a\nb')
  })
  // MUTATION: drop the CRLF step → an untouched multi-line field (DB CRLF, textarea LF) is sent and paid for.
  it('edit surfaces: an untouched multi-line field loaded as CRLF is NOT sent (UIR revise, inspection edit)', () => {
    const fd = new FormData()
    fd.set('what_text', 'line one\nline two')                    // the textarea's value (LF)
    fd.set('who_text', 'guard A\nguard B, changed')
    expect(formDataSegments(fd, UIR_FILING_FIELDS, { what_text: 'line one\r\nline two', who_text: 'guard A\r\nguard B' }).map((x) => x.field))
      .toEqual(['who_text'])
    const insp = new FormData()
    insp.set('rm_mic_concerns', 'wala po\nkonsern ')
    insp.set('sa_recommendation', 'bago\nna ito')
    const out = formDataSegments(insp, INSPECTION_FILING_FIELDS, { rm_mic_concerns: 'wala po\r\nkonsern', sa_recommendation: 'luma\r\nna ito' })
    expect(out).toEqual([{ field: 'sa_recommendation', label: 'SA Recommendation', text: 'bago\r\nna ito' }])   // sent in the persisted form
  })
  // MUTATION: drop the CRLF step → every multi-line Use / Keep / Edit below derives "superseded".
  it('over the real multipart wire: a multi-line Use records "use", Keep records "keep", Edit records "edit"', async () => {
    for (const field of ['what_text', 'rm_mic_concerns'] as const) {
      const typed = 'line one\nline two'                                       // what the textarea holds
      const form = new FormData(); form.set(field, typed)
      const [seg] = formDataSegments(form, field === 'what_text' ? UIR_FILING_FIELDS : INSPECTION_FILING_FIELDS)
      // the server stores original = the segment as sent, suggested = persistedForm(model output in LF) (filing.ts)
      const check = { original: seg.text, suggested: persistedForm(field, 'Line one.\nLine two.')! }
      const item: ReviewItem = { checkId: K1, key: field, field, label: 'X', original: check.original, suggested: check.suggested, categories: ['grammar'], driftFlags: [], missingNumbers: [], missingNames: [] }
      for (const [choice, want] of [[{ choice: 'use' }, 'use'], [{ choice: 'keep' }, 'keep'], [{ choice: 'edit', text: 'My line.\nMy second.' }, 'edit']] as const) {
        const g = buildGrammar('tok', [item], { [K1]: choice })
        const fd = new FormData(); fd.set(field, typed)
        writeGrammarToFormData(fd, g)
        const received = await overTheWire(fd)                                   // what the save action reads
        const saved = persistedForm(field, String(received.get(field)))         // what it persists
        const claim = (JSON.parse(String(received.get('__grammar_decisions'))) as Array<{ finalText: string | null }>)[0].finalText
        expect(recorderChoice(saved, claim, check), `${field} ${choice.choice}`).toBe(want)
      }
    }
  })
})

describe('newline-insensitive baselines on every edit surface', () => {
  // MUTATION: compare persistedForm(baseline) === text again (no lfNewlines) → the IAS case is sent.
  it('a typed-parameter field (IAS edit) loaded with CRLF and shown as LF is not sent; a real edit still is', () => {
    const out = buildFilingSegments([
      { field: 'incident_what', label: 'What', text: 'iniwan ang post\nng walang paalam', baseline: 'iniwan ang post\r\nng walang paalam' },
      { field: 'incident_why', label: 'Why', text: 'walang dahilan\nna binigay', baseline: 'walang dahilan\r\nbinigay' },
    ])
    expect(out).toEqual([{ field: 'incident_why', label: 'Why', text: 'walang dahilan\nna binigay' }])
  })
})

describe('inspection step labels match each brand\'s form', () => {
  // MUTATION: give PS_INSPECTION_FILING_FIELDS the McDonald's 'RM/MIC Concerns' label (or lower-case 'SA recommendation') → red.
  it("McDonald's says RM/MIC Concerns; Planet Sports says the PS form's Store Manager / ASM Concerns; both say SA Recommendation", () => {
    const label = (list: ReadonlyArray<{ field: string; label: string }>, f: string) => list.find((x) => x.field === f)?.label
    expect(label(INSPECTION_FILING_FIELDS, 'rm_mic_concerns')).toBe('RM/MIC Concerns')
    expect(label(PS_INSPECTION_FILING_FIELDS, 'rm_mic_concerns')).toBe('Store Manager / ASM Concerns')
    for (const list of [INSPECTION_FILING_FIELDS, PS_INSPECTION_FILING_FIELDS]) expect(label(list, 'sa_recommendation')).toBe('SA Recommendation')
  })
})
