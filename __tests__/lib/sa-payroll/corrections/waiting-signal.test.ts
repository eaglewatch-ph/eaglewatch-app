import { describe, it, expect } from 'vitest'
import { waitingChanged, waitingKey } from '@/lib/sa-payroll/corrections/waiting-signal'

const none = new Set<string>()
describe('waitingChanged', () => {
  it('same set (any order) -> false', () => {
    expect(waitingChanged({ known: ['a', 'b'], server: ['b', 'a'], decidedHere: none })).toBe(false)
  })
  it('a new request arrived -> true', () => {
    expect(waitingChanged({ known: ['a'], server: ['a', 'b'], decidedHere: none })).toBe(true)
  })
  it('a request someone else decided or the SA cancelled -> true', () => {
    expect(waitingChanged({ known: ['a', 'b'], server: ['a'], decidedHere: none })).toBe(true)
  })
  it("the reviewer's OWN decision is not a change", () => {
    expect(waitingChanged({ known: ['a', 'b'], server: ['a'], decidedHere: new Set(['b']) })).toBe(false)
  })
  it('own decision plus a new arrival -> still true', () => {
    expect(waitingChanged({ known: ['a', 'b'], server: ['a', 'c'], decidedHere: new Set(['b']) })).toBe(true)
  })
  it('empty -> empty is no change; empty -> one is a change', () => {
    expect(waitingChanged({ known: [], server: [], decidedHere: none })).toBe(false)
    expect(waitingChanged({ known: [], server: ['a'], decidedHere: none })).toBe(true)
  })
})
describe('waitingKey', () => {
  it('is order independent', () => { expect(waitingKey(['b', 'a'])).toBe(waitingKey(['a', 'b'])) })
})
