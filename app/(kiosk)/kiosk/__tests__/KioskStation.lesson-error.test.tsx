import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

const m = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastMessage: vi.fn(),
  lessonMediaUrl: vi.fn(),
}))

vi.mock('sonner', () => ({ toast: { error: m.toastError, message: m.toastMessage } }))
vi.mock('../actions', () => ({
  startKioskSession: vi.fn(async () => ({ ok: true, data: { sessionId: 'sess-1' } })),
  endKioskSession: vi.fn(),
  kioskLessonMediaUrl: m.lessonMediaUrl,
  kioskMarkLessonComplete: vi.fn(),
  kioskSignAcknowledgement: vi.fn(),
  kioskStartExam: vi.fn(),
  kioskSubmitExam: vi.fn(),
}))
vi.mock('../loader-actions', () => ({
  getKioskModules: vi.fn(async () => ({
    ok: true,
    data: [{
      id: 'mod-1', title: 'Module One', isRequired: true, exam: null,
      lessons: [
        { id: 'les-a', title: 'Lesson A', type: 'video', done: false, ackRequiresSignature: false },
        { id: 'les-b', title: 'Lesson B', type: 'video', done: false, ackRequiresSignature: false },
      ],
    }],
  })),
}))
vi.mock('@/components/pickers/EmployeePicker', () => ({
  default: ({ onChange }: { onChange?: (e: unknown) => void }) => (
    <button
      type="button"
      onClick={() => onChange?.({ id: 'emp-1', full_name: 'Test Guard', guard_code: 'G-001', detachment_name: 'Test Detachment' })}
    >
      pick guard
    </button>
  ),
}))

import KioskStation from '../KioskStation'

const FIXED = 'Could not open the lesson. Try again.'
const RAW = 'raw db text'

// One fake pending tab per window.open call, so a test can see which tab was closed.
let tabs: Array<{ close: ReturnType<typeof vi.fn>; closed: boolean; opener: unknown; location: { href: string } }>

async function openLessonList() {
  render(<KioskStation />)
  fireEvent.click(screen.getByRole('button', { name: 'pick guard' }))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Start session for Test Guard/ })) })
  await screen.findByText('Lesson A')
  return screen.getAllByRole('button', { name: 'Open' })
}

beforeEach(() => {
  tabs = []
  vi.spyOn(window, 'open').mockImplementation(() => {
    const tab = { close: vi.fn(), closed: false, opener: window, location: { href: '' } }
    tabs.push(tab)
    return tab as unknown as Window
  })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  m.toastError.mockReset()
  m.toastMessage.mockReset()
  m.lessonMediaUrl.mockReset()
})

describe('KioskStation lesson open errors', () => {
  // Failure caught: a returned { ok:false } left the guard staring at nothing (no toast), and a naive fix would show the raw server text.
  it('shows the fixed text, never the raw server error, when the lesson link comes back not-ok', async () => {
    m.lessonMediaUrl.mockResolvedValue({ ok: false, error: RAW })
    const [openA] = await openLessonList()
    await act(async () => { fireEvent.click(openA) })
    expect(m.toastError).toHaveBeenCalledTimes(1)
    expect(m.toastError).toHaveBeenCalledWith(FIXED)
    expect(JSON.stringify(m.toastError.mock.calls)).not.toContain(RAW)
  })

  // Failure caught: a rejected call (network drop / deploy) had no catch, so the guard saw nothing and the error escaped unhandled.
  it('shows the fixed text and closes the pending tab when the call rejects', async () => {
    m.lessonMediaUrl.mockRejectedValue(new Error(RAW))
    const [openA] = await openLessonList()
    await act(async () => { fireEvent.click(openA) })
    expect(m.toastError).toHaveBeenCalledWith(FIXED)
    expect(JSON.stringify(m.toastError.mock.calls)).not.toContain(RAW)
    expect(tabs).toHaveLength(1)
    expect(tabs[0].close).toHaveBeenCalled()
  })

  // Failure caught: with two taps overlapping, an older slower request failing after a newer tap succeeded toasted an error over a lesson that opened fine.
  it('does not toast for an older request that rejects after a newer tap succeeded', async () => {
    let rejectOlder!: (e: Error) => void
    m.lessonMediaUrl
      .mockImplementationOnce(() => new Promise((_, rej) => { rejectOlder = rej }))
      .mockResolvedValueOnce({ ok: true, data: { url: 'https://example.test/lesson-b' } })
    const [openA, openB] = await openLessonList()
    await act(async () => { fireEvent.click(openA) })
    await act(async () => { fireEvent.click(openB) })
    expect(tabs[1].location.href).toBe('https://example.test/lesson-b')
    await act(async () => { rejectOlder(new Error(RAW)) })
    expect(m.toastError).not.toHaveBeenCalled()
    expect(tabs[0].close).toHaveBeenCalled()
  })

  // Failure caught: the same overlap, but the older request RETURNS { ok:false } late: the not-ok branch toasted a stale error over the opened lesson.
  it('does not toast for an older request that returns not-ok after a newer tap succeeded', async () => {
    let resolveOlder!: (v: unknown) => void
    m.lessonMediaUrl
      .mockImplementationOnce(() => new Promise((res) => { resolveOlder = res }))
      .mockResolvedValueOnce({ ok: true, data: { url: 'https://example.test/lesson-b' } })
    const [openA, openB] = await openLessonList()
    await act(async () => { fireEvent.click(openA) })
    await act(async () => { fireEvent.click(openB) })
    expect(tabs[1].location.href).toBe('https://example.test/lesson-b')
    await act(async () => { resolveOlder({ ok: false, error: RAW }) })
    expect(m.toastError).not.toHaveBeenCalled()
    expect(tabs[0].close).toHaveBeenCalled()
  })
})
