// lib/awol/letter-generate-errors.test.ts
// generateAndStoreLetter must never hand a raw Postgres / storage / renderer message back to the caller
// (its result flows to the batch + notice server actions and on to a toast).
import { describe, it, expect, vi, beforeEach } from 'vitest'

type DbErr = { code?: string; message: string } | null
let uploadErr: DbErr = null
let remailErr: DbErr = null
let updateErr: DbErr = null
let renderThrows: Error | null = null

const NOTICE = {
  id: 'n1', sequence: 1, case_id: 'c1', pdf_path: null, address_snapshot: null,
  awol_cases: {
    id: 'c1', reason: 'awol', reason_clause: null, last_duty_date: '2026-10-01', ao_control_no: null,
    detachment_id: 'd1', current_notice_sequence: 1, awol_notices: [],
    employees: {
      id: 'e1', full_name: 'Test Guard', guard_code: 'G-1',
      address_street: '1 Test St', address_barangay: 'Brgy Test', address_city: 'Test City', address_postal_code: '1000',
      detachments: { name: 'Test Detachment' },
    },
  },
}

vi.mock('server-only', () => ({}))
vi.mock('@react-pdf/renderer', () => ({
  renderToBuffer: async () => { if (renderThrows) throw renderThrows; return Buffer.from('pdf') },
}))
vi.mock('@/lib/awol/letter-template', () => ({ AwolLetterPdf: () => null }))
vi.mock('@/lib/awol/settings', () => ({
  getAwolSettings: async () => ({
    deploymentOfficerName: 'A', deploymentOfficerTitle: 'B', deploymentManagerName: 'C', deploymentManagerTitle: 'D', hrManagerName: 'E', hrManagerTitle: 'F',
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    storage: { from: () => ({ upload: async () => ({ error: uploadErr }) }) },
    from: (table: string) => {
      if (table === 'awol_batches') return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { week_of: '2026-10-05' } }) }) }) }
      if (table === 'awol_notice_remails') {
        return { update: () => ({ eq: () => ({ is: () => ({ select: async () => ({ data: [{ id: 'r1' }], error: remailErr }) }) }) }) }
      }
      return {
        select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: NOTICE }) }) }),
        update: () => ({ eq: async () => ({ error: updateErr }) }),
      }
    },
  }),
}))

import { generateAndStoreLetter } from './letter-generate'

const RAW = { code: '23505', message: 'duplicate key value violates unique constraint "awol_notices_pkey"' }
const input = { noticeId: 'n1', batchId: 'b1' }

beforeEach(() => {
  uploadErr = null; remailErr = null; updateErr = null; renderThrows = null
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('generateAndStoreLetter — error text', () => {
  it('a renderer exception is replaced by a fixed message and logged server-side', async () => {
    renderThrows = new Error('react-pdf internal stack detail')
    const r = await generateAndStoreLetter(input)
    expect(r).toEqual({ ok: false, error: 'Could not render the letter PDF. Please try again.' })
    expect(console.error).toHaveBeenCalledWith('[awol-letter] pdf render failed', { noticeId: 'n1', error: renderThrows })
  })

  it('a storage upload error never reaches the caller', async () => {
    uploadErr = { message: 'The resource already exists: awol-letters/b1/c1/1.pdf' }
    const r = await generateAndStoreLetter(input)
    expect(r).toEqual({ ok: false, error: 'Could not save the letter PDF. Please try again.' })
  })

  it('a raw Postgres error on the notice update is replaced by the fallback', async () => {
    updateErr = RAW
    const r = await generateAndStoreLetter(input)
    expect(r).toEqual({ ok: false, error: 'Could not attach the letter to the notice. Please try again.' })
    expect(console.error).toHaveBeenCalledWith('[awol-letter] notice update failed', { noticeId: 'n1', error: RAW })
  })

  it('a P0001 business message on the notice update still passes through', async () => {
    updateErr = { code: 'P0001', message: 'This notice is already mailed.' }
    expect(await generateAndStoreLetter(input)).toEqual({ ok: false, error: 'This notice is already mailed.' })
  })

  it('a raw Postgres error on the re-mail sidecar update is replaced by the fallback', async () => {
    remailErr = RAW
    const r = await generateAndStoreLetter({ ...input, remailId: 'r1' })
    expect(r).toEqual({ ok: false, error: 'Could not attach the letter to the re-mail. Please try again.' })
  })

  it('success is unchanged', async () => {
    const r = await generateAndStoreLetter(input)
    expect(r.ok).toBe(true)
  })
})
