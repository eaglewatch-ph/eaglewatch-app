import { describe, it, expect } from 'vitest'
import { payrollSubmittedBlockMessage, viewerOwnsRecord } from '../blocked-copy'
import { ownSubmittedChangeMessage } from '@/lib/sa-payroll/soundoff-guard-errors'
import { submittedPeriodsMessage } from '@/lib/sa-payroll/corrections/commit'

const NOT_OWN_GENERIC = 'This sound-off is in a payroll period that is already submitted. Ask an admin to send the period back first.'

describe('payrollSubmittedBlockMessage', () => {
  it('the owner sees the own copy with the first period code', () => {
    expect(payrollSubmittedBlockMessage(true, ['2126', '2127'])).toBe(ownSubmittedChangeMessage('2126'))
    expect(payrollSubmittedBlockMessage(true, ['2126'])).toContain('Withdraw submission')
  })
  it('the owner with no period code sees the own copy without one', () => {
    expect(payrollSubmittedBlockMessage(true, [])).toBe(ownSubmittedChangeMessage(null))
  })
  it('a viewer who is not the owner sees both existing strings unchanged', () => {
    expect(payrollSubmittedBlockMessage(false, ['2126', '2127'])).toBe(submittedPeriodsMessage(['2126', '2127']))
    expect(payrollSubmittedBlockMessage(false, [])).toBe(NOT_OWN_GENERIC)
  })
})

describe('viewerOwnsRecord', () => {
  const clientReturning = (result: { data?: unknown; error?: unknown } | (() => never)) => ({
    from: () => ({ select: () => ({ or: () => (typeof result === 'function' ? result() : Promise.resolve(result)) }) }),
  })

  it('true when the viewer is the record\'s SA (primary or linked login: the id set decides)', async () => {
    expect(await viewerOwnsRecord(clientReturning({ data: [{ id: 'sa-alias' }, { id: 'sa-primary' }], error: null }), 'u1', 'sa-alias')).toBe(true)
  })
  it('false for someone else\'s record', async () => {
    expect(await viewerOwnsRecord(clientReturning({ data: [{ id: 'sa-mine' }], error: null }), 'u1', 'sa-other')).toBe(false)
  })
  it('a failed lookup falls back to not-own (the existing strings), a thrown one too', async () => {
    expect(await viewerOwnsRecord(clientReturning({ data: null, error: { message: 'boom' } }), 'u1', 'sa1')).toBe(false)
    expect(await viewerOwnsRecord(clientReturning(() => { throw new Error('network') }), 'u1', 'sa1')).toBe(false)
  })
})
