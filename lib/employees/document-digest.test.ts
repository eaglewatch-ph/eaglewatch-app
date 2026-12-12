// lib/employees/document-digest.test.ts
import { describe, it, expect } from 'vitest'
import { buildAdminDigest, buildSupervisorDigests, type DigestLine } from './document-digest'

const line = (over: Partial<DigestLine> = {}): DigestLine => ({
  detachmentId: 'det-1', detachmentName: 'Alpha Site',
  employeeName: 'Juan Cruz', docLabel: 'SBR License', tier: 30, expired: false, ...over,
})

describe('buildAdminDigest', () => {
  it('returns null when there are zero lines (no "nothing to report")', () => {
    expect(buildAdminDigest([])).toBeNull()
  })

  it('titles with total + expired counts and groups by detachment', () => {
    const d = buildAdminDigest([
      line(),
      line({ expired: true, tier: -1, employeeName: 'Ana Reyes', docLabel: 'NBI' }),
      line({ detachmentId: 'det-2', detachmentName: 'Bravo Site', employeeName: 'Leo Sy' }),
    ])!
    expect(d.title).toBe('Document expiry digest — 3 documents (1 expired)')
    expect(d.body).toContain('— Alpha Site —')
    expect(d.body).toContain('— Bravo Site —')
    expect(d.body).toContain('Juan Cruz — SBR License — in 30 days')
    expect(d.body).toContain('Ana Reyes — NBI — expired')
  })

  it('omits the "(N expired)" suffix when nothing is expired', () => {
    expect(buildAdminDigest([line()])!.title).toBe('Document expiry digest — 1 document')
  })

  it('caps by DOCUMENT count (not lines) so headers do not steal the budget', () => {
    const many = Array.from({ length: 120 }, (_, i) =>
      line({ detachmentId: 'det-x', detachmentName: 'X', employeeName: `E${i}` }))
    const d = buildAdminDigest(many)!
    // 120 docs, cap 100 → 20 hidden documents (the single header does NOT count).
    expect(d.body).toContain('…and 20 more documents')
    // 1 header + 100 doc lines + 1 overflow line = 102 lines.
    expect(d.body.split('\n').length).toBe(102)
  })

  it('does not leave a dangling header when the budget is hit at a group boundary', () => {
    // 100 docs at Site A fill the cap exactly; Site B's docs are all hidden and
    // Site B's header must NOT appear (nothing would sit under it).
    const a = Array.from({ length: 100 }, (_, i) => line({ detachmentName: 'A', employeeName: `A${i}` }))
    const b = [line({ detachmentId: 'det-2', detachmentName: 'B', employeeName: 'Bee' })]
    const d = buildAdminDigest([...a, ...b])!
    expect(d.body).toContain('— A —')
    expect(d.body).not.toContain('— B —')
    expect(d.body).toContain('…and 1 more document')
  })

  it('pluralises the overflow tail correctly for a single hidden document', () => {
    const many = Array.from({ length: 101 }, (_, i) => line({ employeeName: `E${i}` }))
    expect(buildAdminDigest(many)!.body).toContain('…and 1 more document')
  })
})

describe('buildSupervisorDigests', () => {
  it('produces one digest per detachment that has crossings, skipping null detachments', () => {
    const m = buildSupervisorDigests([
      line(),
      line({ employeeName: 'Ana Reyes', expired: true, tier: -1 }),
      line({ detachmentId: 'det-2', detachmentName: 'Bravo', employeeName: 'Leo Sy' }),
      line({ detachmentId: null, detachmentName: 'Unassigned', employeeName: 'NoDet' }),
    ])
    expect([...m.keys()].sort()).toEqual(['det-1', 'det-2'])
    expect(m.get('det-1')!.title).toBe('2 documents expiring (1 expired)')
    expect(m.get('det-1')!.body).toContain('Juan Cruz — SBR License — in 30 days')
    expect(m.get('det-2')!.title).toBe('1 document expiring')
  })

  it('caps supervisor bodies at 10 names with an "and N more" tail', () => {
    const many = Array.from({ length: 14 }, (_, i) =>
      line({ employeeName: `E${i}` }))
    expect(buildSupervisorDigests(many).get('det-1')!.body).toContain('…and 4 more')
  })
})
