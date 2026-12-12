import { describe, it, expect } from 'vitest'
import { ACK_BY_NAME_MAX, ackByNameTooLong, cleanAckByName } from '../confirmed-by-name'

describe('cleanAckByName', () => {
  it('trims, and maps blank / non-string to null', () => {
    expect(cleanAckByName('  Ana Reyes ')).toBe('Ana Reyes')
    expect(cleanAckByName('')).toBeNull()
    expect(cleanAckByName('   ')).toBeNull()
    expect(cleanAckByName(null)).toBeNull()
    expect(cleanAckByName(undefined)).toBeNull()
    expect(cleanAckByName(42)).toBeNull()
  })
})

describe('ackByNameTooLong', () => {
  it('allows up to the cap and refuses one past it', () => {
    expect(ackByNameTooLong(null)).toBe(false)
    expect(ackByNameTooLong('x'.repeat(ACK_BY_NAME_MAX))).toBe(false)
    expect(ackByNameTooLong('x'.repeat(ACK_BY_NAME_MAX + 1))).toBe(true)
  })
})
