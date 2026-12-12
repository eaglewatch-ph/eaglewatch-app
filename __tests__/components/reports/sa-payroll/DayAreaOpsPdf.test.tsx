// @vitest-environment node
import { describe, it, expect } from 'vitest'
import type { ReactNode } from 'react'
import { DayAreaOpsPdf } from '@/components/reports/sa-payroll/DayAreaOpsPdf'
import { CURRENT_ASSIGNMENT_NOTE } from '@/lib/sa-payroll/assigned-stores-note'
import { buildDayPrintModel } from '@/lib/sa-payroll/day-print-model'

/** Every string the element tree renders (the component only nests host elements, so props.children is the whole tree). */
function texts(node: ReactNode): string[] {
  if (node === null || node === undefined || typeof node === 'boolean') return []
  if (typeof node === 'string' || typeof node === 'number') return [String(node)]
  if (Array.isArray(node)) return node.flatMap(texts)
  const el = node as { props?: { children?: ReactNode } }
  return texts(el.props?.children)
}

describe('DayAreaOpsPdf', () => {
  it('labels the Planned column as the CURRENT assignment list (no history) so a past day is not read as that day’s plan', () => {
    const data = buildDayPrintModel({ saName: 'Maria Cruz', workDate: '2026-11-03', stores: [{ detachmentId: 'd1', name: 'McDo Alpha' }], visits: [], reviewers: [] })
    const all = texts(DayAreaOpsPdf({ data }))
    expect(all.some((t) => t.includes(CURRENT_ASSIGNMENT_NOTE))).toBe(true)
    expect(CURRENT_ASSIGNMENT_NOTE).toMatch(/currently assigned/i)
    expect(CURRENT_ASSIGNMENT_NOTE).toMatch(/no history/i)
  })
})
