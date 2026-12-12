import { describe, it, expect } from 'vitest'
import { parseDigestBody, countDigestDocs } from '@/lib/notifications/parse-digest'

describe('parseDigestBody', () => {
  it('parses the grouped admin digest into headers + docs', () => {
    const body = [
      '— UP-Ayala TechnoHub —',
      'Katiya, Disera M. — Barangay Clearance — in 7 days',
      '— McDo Store 180 —',
      'Cegudi, Kavo M. — Police Clearance — expired',
    ].join('\n')
    const items = parseDigestBody(body)
    expect(items).toEqual([
      { kind: 'header', site: 'UP-Ayala TechnoHub' },
      { kind: 'doc', name: 'Katiya, Disera M.', doc: 'Barangay Clearance', timing: 'in 7 days', expired: false },
      { kind: 'header', site: 'McDo Store 180' },
      { kind: 'doc', name: 'Cegudi, Kavo M.', doc: 'Police Clearance', timing: 'expired', expired: true },
    ])
    expect(countDigestDocs(items)).toBe(2)
  })

  it('parses the header-less supervisor digest (doc lines only)', () => {
    const items = parseDigestBody('Juan Cruz — SBR License — in 30 days\nAna Reyes — NBI — expired')
    expect(items.map((i) => i.kind)).toEqual(['doc', 'doc'])
    expect(countDigestDocs(items)).toBe(2)
  })

  it('captures the overflow tail as a `more` item, not a document', () => {
    const items = parseDigestBody('Juan Cruz — SBR — in 7 days\n…and 20 more documents')
    expect(items[1]).toEqual({ kind: 'more', text: '…and 20 more documents' })
    expect(countDigestDocs(items)).toBe(1)
  })

  it('skips blank lines and marks expired case-insensitively', () => {
    const items = parseDigestBody('\nAna — NBI — EXPIRED\n')
    expect(items).toEqual([{ kind: 'doc', name: 'Ana', doc: 'NBI', timing: 'EXPIRED', expired: true }])
  })

  it('does not drop an unexpected single-segment line', () => {
    const items = parseDigestBody('just some text')
    expect(items).toEqual([{ kind: 'doc', name: 'just some text', doc: '', timing: '', expired: false }])
  })
})
