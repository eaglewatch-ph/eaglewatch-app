import { describe, expect, it } from 'vitest'
import { isEmptySnapshot, parseTemplateDraft, templateDraftKey } from '../template-draft'

describe('template draft helpers', () => {
  it('keys by template, guide version and viewer', () => {
    const k = templateDraftKey('t1', 'v1', 'u1')
    expect(k).toBe('ew:draft:v1:guard-guide:t1:v1:u1')
    expect(templateDraftKey('t1', 'v2', 'u1')).not.toBe(k)
    expect(templateDraftKey('t1', 'v1', 'u2')).not.toBe(k)
  })

  it('keeps only known field ids with string values and known recipients, in template order', () => {
    const snap = parseTemplateDraft(
      { values: { a: 'x', zzz: 'no', b: 3 }, opened: ['sic', 'ghost', 'supervisor'] },
      ['a', 'b'],
      ['supervisor', 'sic'],
    )
    expect(snap).toEqual({ values: { a: 'x' }, opened: ['supervisor', 'sic'] })
  })

  it('treats junk and empty drafts as no draft', () => {
    expect(parseTemplateDraft({}, ['a'], [])).toBeNull()
    expect(parseTemplateDraft({ values: [], opened: 'x' }, ['a'], [])).toBeNull()
    expect(isEmptySnapshot({ values: {}, opened: [] })).toBe(true)
    expect(isEmptySnapshot({ values: { a: '' }, opened: [] })).toBe(false) // a cleared field is still an edit
  })
})
