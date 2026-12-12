import { describe, it, expect } from 'vitest'
import { readFailed } from '@/lib/sa-payroll/read-failed'

describe('readFailed', () => {
  it('an error object is a failed read', () => {
    expect(readFailed({ error: { message: 'boom' }, status: 500 })).toBe(true)
  })
  it('status 0 (network failure, no error object) is a failed read', () => {
    expect(readFailed({ error: null, status: 0 })).toBe(true)
  })
  it('a clean 200 and a clean read with no status are not failures', () => {
    expect(readFailed({ error: null, status: 200 })).toBe(false)
    expect(readFailed({ error: null })).toBe(false)
  })
})
