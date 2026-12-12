import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isLicencePosting, licencePostingVerdict } from '@/lib/doc201/licence-posting-state'
import cases from '../__fixtures__/licence-posting-state-cases.json'

// ONE truth table, two readers: this file runs it against the TypeScript twin; supabase/tests/licence_posting_foundation.test.sql
// embeds the SAME table (between the `licence-posting-state-json` markers) and runs it against licence_posting_verdict and
// licence_is_posting. A screen and the database that disagree would show a chip the block does not honour (or the reverse).
type VerdictCase = { id: string; type: string | null; placeholder: boolean; expiry: string | null; today: string; verdict: string }
type PostingCase = { id: string; oldStatus: string | null; oldDet: string | null; newStatus: string; newDet: string | null; insert: boolean; posting: boolean }
const VERDICTS = cases.verdict as VerdictCase[]
const POSTINGS = cases.posting as PostingCase[]

describe('licencePostingVerdict: the shared truth table', () => {
  for (const c of VERDICTS) {
    it(c.id, () => {
      expect(licencePostingVerdict({ employeeType: c.type, isPlaceholder: c.placeholder, expiry: c.expiry, today: c.today })).toBe(c.verdict)
    })
  }
  it('a pending renewal wins over a missing or expired date, but never over scope (a stale one is the caller\'s 14-day rule)', () => {
    expect(licencePostingVerdict({ employeeType: 'guard', isPlaceholder: false, expiry: null, today: '2026-11-17', renewalPending: true })).toBe('pending_renewal')
    expect(licencePostingVerdict({ employeeType: 'office', isPlaceholder: false, expiry: null, today: '2026-11-17', renewalPending: true })).toBe('valid')
  })
})

describe('isLicencePosting: the shared truth table (off duty, unchanged store and a NULL store are never a posting)', () => {
  for (const c of POSTINGS) {
    it(c.id, () => {
      expect(isLicencePosting({ oldStatus: c.oldStatus, oldDetachmentId: c.oldDet, newStatus: c.newStatus, newDetachmentId: c.newDet, isInsert: c.insert })).toBe(c.posting)
    })
  }
})

describe('the pgTAP file embeds exactly this table', () => {
  it('licence_posting_foundation.test.sql carries the same JSON between its markers', () => {
    const sql = readFileSync(join(process.cwd(), 'supabase/tests/licence_posting_foundation.test.sql'), 'utf8')
    const m = /-- licence-posting-state-json-begin\n[\s\S]*?\$json\$([\s\S]*?)\$json\$[\s\S]*?-- licence-posting-state-json-end/.exec(sql)
    expect(m, 'licence-posting-state-json markers present in the pgTAP file').not.toBeNull()
    expect(JSON.parse(m![1])).toEqual(cases)
  })
})
