// @vitest-environment jsdom
// HandedInPapersForm: several originals of one guard in one step. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'
import type { ReceivePaper } from '@/lib/doc201/receive-papers'

const h = vi.hoisted(() => ({ load: vi.fn(), save: vi.fn() }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/doc201/originals-actions', () => ({ loadReceivePapers: h.load, recordHardCopies: h.save }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
// The shared picker has its own tests; here it is two guards to choose from.
vi.mock('@/components/pickers/EmployeePicker', () => ({
  default: ({ onChange }: { onChange: (e: unknown) => void }) => (
    <>
      {['Alpha', 'Bravo'].map((n) => (
        <button key={n} type="button" onClick={() => onChange({ id: n, full_name: `Kilo, ${n}`, guard_code: null })}>{`Pick ${n}`}</button>
      ))}
    </>
  ),
}))

import HandedInPapersForm from '../HandedInPapersForm'

const paper = (docKey: string, held = false): ReceivePaper => ({
  docKey,
  docLabel: docKey,
  lanes: [{ lane: 'current', label: 'For the current document', target: { kind: 'current', expectedGeneration: `gen-${docKey}` }, expiry: '2027-03-01', held, state: held ? 'HR has the original' : 'Hard missing', receiptId: held ? 4 : null }],
})
const papers = (...p: ReceivePaper[]) => ({ ok: true as const, data: { papers: p } })
const box = (name: string) => screen.getByRole('checkbox', { name: new RegExp(name) }) as HTMLInputElement

beforeEach(() => {
  vi.clearAllMocks()
  stubPing()
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('HandedInPapersForm', () => {
  async function pick(name: string) {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: `Pick ${name}` })) })
  }

  it('a paper HR already holds cannot be ticked, so it is never sent', async () => {
    h.load.mockResolvedValue(papers(paper('held_paper', true), paper('nbi_clearance')))
    h.save.mockResolvedValue({ ok: true, data: { results: [{ docKey: 'nbi_clearance', error: null }] } })
    render(<HandedInPapersForm today="2026-12-29" />)
    await pick('Alpha')
    expect(box('held_paper').disabled).toBe(true)
    expect(box('held_paper').checked).toBe(false)
    fireEvent.click(box('nbi_clearance'))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Mark 1 paper received' })) })
    expect(h.save.mock.calls[0][0]).toMatchObject({
      employeeId: 'Alpha', receivedOn: '2026-12-29', items: [{ docKey: 'nbi_clearance', expectedGeneration: 'gen-nbi_clearance', expectedReceiptId: null }],
    })
  })

  it('a paper that was not saved stays ticked with its reason; the saved one is listed and the rows are read again', async () => {
    h.load.mockResolvedValueOnce(papers(paper('police_clearance'), paper('nbi_clearance')))
      .mockResolvedValue(papers(paper('police_clearance'), paper('nbi_clearance', true)))
    h.save.mockResolvedValue({ ok: true, data: { results: [{ docKey: 'police_clearance', error: 'Refused for a reason.' }, { docKey: 'nbi_clearance', error: null }] } })
    render(<HandedInPapersForm today="2026-12-29" />)
    await pick('Alpha')
    fireEvent.click(box('police_clearance'))
    fireEvent.click(box('nbi_clearance'))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Mark 2 papers received' })) })
    expect(box('police_clearance').checked).toBe(true)
    expect(screen.getByRole('alert').textContent).toBe('Refused for a reason.')
    expect(screen.getByRole('status').textContent).toContain('nbi_clearance')
    expect(h.load).toHaveBeenCalledTimes(2)
    expect(box('nbi_clearance').disabled).toBe(true)
  })

  it("a late answer for the previous guard does not put their papers under the next one's name", async () => {
    let answerAlpha!: (v: unknown) => void
    h.load.mockImplementationOnce(() => new Promise((resolve) => { answerAlpha = resolve })).mockResolvedValue(papers(paper('bravo_paper')))
    render(<HandedInPapersForm today="2026-12-29" />)
    await pick('Alpha')
    await pick('Bravo')
    await act(async () => { answerAlpha(papers(paper('alpha_paper'))) })
    expect(box('bravo_paper')).toBeTruthy()
    expect(screen.queryByRole('checkbox', { name: /alpha_paper/ })).toBeNull()
  })

  // A paper with a renewal waiting and a current document: two lanes, the renewal first.
  const lane = paper('nbi_clearance').lanes[0]
  const renewal = { ...lane, lane: 'pending' as const, label: 'For the renewal', target: { kind: 'pending' as const, submissionId: 'sub-1' } }
  const twoLanes = (pending = renewal): ReceivePaper => ({ ...paper('nbi_clearance'), lanes: [pending, lane] })

  it('a refused paper whose document changed is not left ticked, so a retry cannot record it against the other one', async () => {
    h.load.mockResolvedValueOnce(papers(twoLanes())).mockResolvedValue(papers(paper('nbi_clearance')))
    h.save.mockResolvedValue({ ok: true, data: { results: [{ docKey: 'nbi_clearance', error: 'That renewal is no longer pending.' }] } })
    render(<HandedInPapersForm today="2026-12-29" />)
    await pick('Alpha')
    fireEvent.click(box('nbi_clearance'))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Mark 1 paper received' })) })
    expect(box('nbi_clearance').checked).toBe(false)
    expect((screen.getByRole('button', { name: 'Mark received' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByRole('alert').textContent).toBe('That renewal is no longer pending.')
  })

  it('a tick does not carry over to a replacement document in the same lane', async () => {
    const replaced = { ...renewal, target: { kind: 'pending' as const, submissionId: 'sub-2' } }
    h.load.mockResolvedValueOnce(papers(twoLanes())).mockResolvedValue(papers(twoLanes(replaced)))
    h.save.mockResolvedValue({ ok: true, data: { results: [{ docKey: 'nbi_clearance', error: 'That renewal is no longer pending.' }] } })
    render(<HandedInPapersForm today="2026-12-29" />)
    await pick('Alpha')
    fireEvent.click(box('nbi_clearance'))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Mark 1 paper received' })) })
    expect(box('nbi_clearance').checked).toBe(false)
    expect((screen.getByRole('button', { name: 'Mark received' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('both lanes of one paper saved in turn are listed apart, each with its document', async () => {
    h.load.mockResolvedValueOnce(papers(twoLanes())).mockResolvedValue(papers(twoLanes({ ...renewal, held: true })))
    h.save.mockResolvedValue({ ok: true, data: { results: [{ docKey: 'nbi_clearance', error: null }] } })
    render(<HandedInPapersForm today="2026-12-29" />)
    await pick('Alpha')
    fireEvent.click(box('nbi_clearance'))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Mark 1 paper received' })) })
    fireEvent.click(screen.getByRole('radio', { name: 'For the current document' }))
    fireEvent.click(box('nbi_clearance'))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Mark 1 paper received' })) })
    const listed = Array.from(screen.getByRole('status').querySelectorAll('li'), (li) => li.textContent)
    expect(listed).toEqual(['nbi_clearance · For the renewal', 'nbi_clearance · For the current document'])
  })
})
