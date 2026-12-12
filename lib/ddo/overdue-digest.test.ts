import { describe, it, expect } from 'vitest'
import { buildOverdueDigestMessage } from './overdue-digest'

const row = (name: string) => ({ name } as any)

describe('buildOverdueDigestMessage', () => {
  it('singularizes for one site', () => {
    const { title, body } = buildOverdueDigestMessage([row('Alpha')])
    expect(title).toBe("1 detachment is missing this month's Duty Detail Order")
    expect(body).toContain('Alpha')
    expect(body).toContain('filing deadline')
  })
  it('pluralizes and lists up to 5 names with a +N more suffix', () => {
    const rows = ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map(row)
    const { title, body } = buildOverdueDigestMessage(rows)
    expect(title).toBe("7 detachments are missing this month's Duty Detail Order")
    expect(body).toContain('A, B, C, D, E, +2 more')
  })
})

describe('buildOverdueDigestMessage variant', () => {
  const rows = [{ name: 'Alpha' }, { name: 'Bravo' }]
  it("defaults to the initial digest (no 'Second reminder' prefix)", () => {
    const { title } = buildOverdueDigestMessage(rows)
    expect(title).not.toMatch(/second reminder/i)
  })
  it("prefixes the title for the reminder variant", () => {
    const { title, body } = buildOverdueDigestMessage(rows, 'reminder')
    expect(title).toMatch(/^Second reminder:/)
    expect(body).toMatch(/still/i)
  })
})
