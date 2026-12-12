import { describe, it, expect, vi } from 'vitest'

const logMock = vi.fn()
vi.mock('server-only', () => ({}))
vi.mock('../email-log', () => ({ logEmailSend: (...a: unknown[]) => logMock(...a) }))

import { fanoutCapExceeded, logCappedBlast } from '../fanout-cap'

describe('fanoutCapExceeded', () => {
  it('null/undefined cap → never exceeded', () => {
    expect(fanoutCapExceeded(null, 500)).toBe(false)
    expect(fanoutCapExceeded(undefined, 500)).toBe(false)
  })
  it('under / at cap → false; over → true', () => {
    expect(fanoutCapExceeded(10, 9)).toBe(false)
    expect(fanoutCapExceeded(10, 10)).toBe(false)
    expect(fanoutCapExceeded(10, 11)).toBe(true)
  })
})

describe('logCappedBlast', () => {
  it('writes ONE summary suppressed row (not N)', async () => {
    await logCappedBlast('admin', 'some.kind', 42, 'Subject')
    expect(logMock).toHaveBeenCalledTimes(1)
    expect(logMock).toHaveBeenCalledWith(expect.objectContaining({
      to: '(blast of 42 suppressed)', source: 'admin', kind: 'some.kind',
      subject: 'Subject', status: 'suppressed', reason: 'fanout_cap',
    }))
  })
})
