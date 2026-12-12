// @vitest-environment jsdom
// Detachment inspections post their clock times as time_in / time_out; the SP forms keep start_time / end_time (default).
import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/react'
import VisitSpanFields from '../VisitSpanFields'

const props = { mode: 'new' as const, todayPht: '2026-11-17', inputCls: 'i', labelCls: 'l' }

describe('VisitSpanFields field names', () => {
  it('startName / endName rename the two time inputs; the dates and the version marker are unchanged', () => {
    const { container } = render(<form><VisitSpanFields {...props} startName="time_in" endName="time_out" /></form>)
    const names = [...container.querySelectorAll('input')].map((i) => i.getAttribute('name'))
    expect(names).toEqual(expect.arrayContaining(['visit_date', 'end_date', 'time_in', 'time_out', 'visit_fields_v']))
    expect(names).not.toContain('start_time')
    expect(container.querySelector('label[for="time_in"]')).not.toBeNull()
    expect((container.querySelector('input[name="visit_date"]') as HTMLInputElement).value).toBe('2026-11-17')
  })
  it('defaults stay start_time / end_time (SP forms unchanged)', () => {
    const { container } = render(<form><VisitSpanFields {...props} /></form>)
    const names = [...container.querySelectorAll('input')].map((i) => i.getAttribute('name'))
    expect(names).toEqual(expect.arrayContaining(['start_time', 'end_time']))
  })
})
