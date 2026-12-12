import { describe, it, expect } from 'vitest'
import { soleTerminalOwner, type PhoneOwner } from '@/lib/dashboard/slot-terminal-guards'

const owner = (over: Partial<PhoneOwner>): PhoneOwner => ({
  id: 'e1', full_name: 'Sebami, Vosemi Aram B.', status: 'resigned', guard_code: '15857', ...over,
})

describe('soleTerminalOwner', () => {
  it('a phone owned only by a departed guard identifies them (live: Bakelo / Vorisa / Tumanek)', () => {
    expect(soleTerminalOwner([owner({})])?.id).toBe('e1')
    expect(soleTerminalOwner([owner({ status: 'dismissed' })])?.id).toBe('e1')
    expect(soleTerminalOwner([owner({ status: 'awol_permanent' })])?.id).toBe('e1')
  })

  it('a phone shared with ANY active employee is ambiguous — never flagged', () => {
    expect(soleTerminalOwner([owner({}), owner({ id: 'e2', status: 'on_duty' })])).toBeNull()
  })

  it('a phone matching nobody flags nothing', () => {
    expect(soleTerminalOwner([])).toBeNull()
  })

  it('non-terminal but currently-out statuses are still active — not flagged', () => {
    expect(soleTerminalOwner([owner({ status: 'under_investigation' })])).toBeNull()
    expect(soleTerminalOwner([owner({ status: 'awol_unverified' })])).toBeNull()
  })
})
