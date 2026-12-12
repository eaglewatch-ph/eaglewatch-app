// lib/reports/account-not-linked.test.ts
import { describe, it, expect } from 'vitest'
import { isAccountNotLinkedError } from './account-not-linked'

describe('isAccountNotLinkedError', () => {
  it('matches every known not-linked report error', () => {
    const known = [
      'No guard or SA record found for your account. Ask an admin to link your account.',
      'No security assistant record found for your account. Ask an admin to link your account.',
      'No employee record linked to your account. Ask an admin to link your account.',
      'No SA record linked to your account.',
      'No Security Assistant record found for your account.',
    ]
    for (const m of known) expect(isAccountNotLinkedError(m)).toBe(true)
  })
  it('does not match unrelated errors', () => {
    for (const m of [
      'Photo failed to upload — retry or remove it.',
      'Network error. Please try again.',
      'You are outside this store\'s coverage window.',
      '', null, undefined,
    ]) expect(isAccountNotLinkedError(m as string)).toBe(false)
  })
})
