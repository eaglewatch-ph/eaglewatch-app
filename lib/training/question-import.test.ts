import { describe, it, expect } from 'vitest'
import { parseQuestionImport } from './question-import'

describe('parseQuestionImport', () => {
  it('parses a single MCQ with a leading-star correct marker and strips the stem prefix', () => {
    const out = parseQuestionImport(`Q: A guard's primary duty is to...
A) Detain
*B) Observe & report
C) Investigate`)
    expect(out.errors).toEqual([])
    expect(out.questions).toHaveLength(1)
    expect(out.questions[0].stem).toBe("A guard's primary duty is to...")
    expect(out.questions[0].options).toEqual([
      { key: 'A', text: 'Detain' },
      { key: 'B', text: 'Observe & report' },
      { key: 'C', text: 'Investigate' },
    ])
    expect(out.questions[0].correctKey).toBe('B')
    expect(out.questions[0].explanation).toBeUndefined()
  })

  it('parses multiple questions separated by a blank line and captures explanation', () => {
    const out = parseQuestionImport(`1. First?
A) no
B) yes *

2. Second?
*A) right
B) wrong
Explanation: A is correct because reasons.`)
    expect(out.errors).toEqual([])
    expect(out.questions).toHaveLength(2)
    expect(out.questions[0].correctKey).toBe('B')
    expect(out.questions[1].correctKey).toBe('A')
    expect(out.questions[1].explanation).toBe('A is correct because reasons.')
  })

  it('captures an optional Hint line and leaves it undefined when absent', () => {
    const out = parseQuestionImport(`Q: What does a guard do first on duty?
*A) Sound off
B) Sleep
Hint: It is the very first thing logged at the start of a shift.
Explanation: Sounding off logs the start of the shift.

Q: Second question?
*A) yes
B) no`)
    expect(out.errors).toEqual([])
    expect(out.questions).toHaveLength(2)
    expect(out.questions[0].hint).toBe('It is the very first thing logged at the start of a shift.')
    expect(out.questions[0].explanation).toBe('Sounding off logs the start of the shift.')
    expect(out.questions[0].correctKey).toBe('A')
    expect(out.questions[1].hint).toBeUndefined()
  })

  it('reports an error when no correct option is marked', () => {
    const out = parseQuestionImport(`Stem?
A) one
B) two`)
    expect(out.questions).toHaveLength(0)
    expect(out.errors[0]).toMatch(/no correct option/i)
  })

  it('reports an error when more than one correct option is marked', () => {
    const out = parseQuestionImport(`Stem?
*A) one
*B) two`)
    expect(out.questions).toHaveLength(0)
    expect(out.errors[0]).toMatch(/multiple correct/i)
  })

  it('reports an error when a block has fewer than two options', () => {
    const out = parseQuestionImport(`Stem with no options?`)
    expect(out.questions).toHaveLength(0)
    expect(out.errors[0]).toMatch(/at least two options/i)
  })
})
