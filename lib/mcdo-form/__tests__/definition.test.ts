import { describe, expect, it } from 'vitest'
import type { FormDefinition } from '../types'
import {
  QUESTION_KEYS,
  QUESTION_TITLES,
  colourChoice,
  colourOfType,
  definitionFingerprint,
  findLiveChoice,
  resolveQuestions,
} from '../definition'
import raw from './fixtures/form-def.synthetic.json'

const def = raw as unknown as FormDefinition
const clone = (): FormDefinition => structuredClone(def)

describe('resolveQuestions', () => {
  it('has 22 keys and the fixture has 22 questions', () => {
    expect(QUESTION_KEYS).toHaveLength(22)
    expect(def.questions).toHaveLength(22)
  })

  it('resolves all 22 keys, keeping live titles (double-space title included)', () => {
    const r = resolveQuestions(def)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(Object.keys(r.q)).toHaveLength(22)
    expect(r.q.typeRed.title).toBe('TYPE OF CODE RED SECURITY/SAFETY  INCIDENTS (HIGH RISK)')
    expect(r.q.typeRed.choices).toContain('Loitering / Overstaying ')
    expect(r.q.typeOrange.choices).toContain('Fake Bill Detector ')
    expect(new Set(Object.values(r.q).map((x) => x.id)).size).toBe(22)
  })

  it('matches after whitespace-collapse and case-fold', () => {
    const d = clone()
    const red = d.questions.find((x) => x.title.startsWith('TYPE OF CODE RED'))!
    red.title = '  type of code red security/safety incidents   (high risk) '
    const r = resolveQuestions(d)
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.q.typeRed.title).toBe(red.title)
  })

  it('reports a missing question', () => {
    const d = clone()
    d.questions = d.questions.filter((x) => x.title !== 'STATUS OF INCIDENT')
    expect(resolveQuestions(d)).toEqual({ ok: false, missing: ['status'] })
  })

  it('titles table matches the fixture exactly', () => {
    const titles = new Set(def.questions.map((x) => x.title))
    for (const k of QUESTION_KEYS) expect(titles.has(QUESTION_TITLES[k])).toBe(true)
  })
})

describe('colour helpers', () => {
  const r = resolveQuestions(def)
  if (!r.ok) throw new Error('fixture does not resolve')
  const q = r.q

  it('colourOfType finds the TYPE question holding the exact choice', () => {
    expect(colourOfType(q, 'Defective CCTV System')).toBe('red')
    expect(colourOfType(q, 'Bomb Threat')).toBe('blue')
    expect(colourOfType(q, 'Fake Bill Detector ')).toBe('orange')
    expect(colourOfType(q, 'Lost Item')).toBe('green')
  })

  it('colourOfType is byte-exact (trailing space matters)', () => {
    expect(colourOfType(q, 'Fake Bill Detector')).toBeNull()
    expect(colourOfType(q, 'Nope')).toBeNull()
  })

  it('colourChoice returns the live CODE <COLOUR> choice', () => {
    expect(colourChoice(q, 'red')).toBe('CODE RED (HIGH RISK / IMMEDIATE ACTION)')
    expect(colourChoice(q, 'green')).toBe('CODE GREEN (LOW RISK)')
  })

  it('findLiveChoice returns the live text for a whitespace-different request', () => {
    expect(findLiveChoice(q.status, 'progress report to follow')).toBe('PROGRESS REPORT TO FOLLOW ')
    expect(findLiveChoice(q.status, 'NOPE')).toBeNull()
  })
})

describe('definitionFingerprint', () => {
  const base = definitionFingerprint(def)

  it('is a stable sha256 hex', () => {
    expect(base).toMatch(/^[0-9a-f]{64}$/)
    expect(definitionFingerprint(clone())).toBe(base)
  })

  it('changes on a choice text', () => {
    const d = clone()
    d.questions[1].choices[0] = 'North RRO '
    expect(definitionFingerprint(d)).not.toBe(base)
  })

  it('changes on a required flip', () => {
    const d = clone()
    d.questions[0].required = true
    expect(definitionFingerprint(d)).not.toBe(base)
  })

  it('changes on a 23rd question', () => {
    const d = clone()
    d.questions.push({ id: 'rX', title: 'Extra', type: 'Question.TextField', required: false, order: 99999, choices: [], branchInfo: [] })
    expect(definitionFingerprint(d)).not.toBe(base)
  })

  it('changes on an acceptingResponses flip', () => {
    const d = clone()
    d.acceptingResponses = false
    expect(definitionFingerprint(d)).not.toBe(base)
  })

  it('changes on a branch target', () => {
    const d = clone()
    d.questions[1].branchInfo[0] = 'rOther'
    expect(definitionFingerprint(d)).not.toBe(base)
  })

  it('does not change when the input array is reordered', () => {
    const d = clone()
    d.questions.reverse()
    expect(definitionFingerprint(d)).toBe(base)
  })
})
