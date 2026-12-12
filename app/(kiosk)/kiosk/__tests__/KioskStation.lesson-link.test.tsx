import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react'

// The kiosk route mounts no Toaster, so the pop-up-safe tab helper's toast is invisible there: a refused tab (or a failed signing call) must show
// inline on the lesson row instead of the tap silently doing nothing.
const h = vi.hoisted(() => ({
  media: vi.fn(),
  modules: vi.fn(),
}))
vi.mock('../actions', () => ({
  startKioskSession: vi.fn(), endKioskSession: vi.fn(), kioskLessonMediaUrl: h.media,
  kioskMarkLessonComplete: vi.fn(), kioskSignAcknowledgement: vi.fn(), kioskStartExam: vi.fn(), kioskSubmitExam: vi.fn(),
}))
vi.mock('../loader-actions', () => ({ getKioskModules: h.modules }))
vi.mock('@/components/pickers/EmployeePicker', () => ({
  default: ({ onChange }: { onChange: (e: unknown) => void }) => (
    <button onClick={() => onChange({ id: 'e1', full_name: 'Test Guard', guard_code: 'G-1', detachment_name: 'Site A' })}>pick</button>
  ),
}))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), message: vi.fn() } }))

import KioskStation from '../KioskStation'
import { startKioskSession } from '../actions'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks() })

async function openLessonList() {
  h.modules.mockResolvedValue({ ok: true, data: [{
    id: 'm1', title: 'Module One', isRequired: false, exam: null,
    lessons: [{ id: 'l1', title: 'Lesson One', type: 'video', done: false }],
  }] })
  vi.mocked(startKioskSession).mockResolvedValue({ ok: true, data: { sessionId: 's1' } } as never)
  render(<KioskStation />)
  fireEvent.click(screen.getByText('pick'))
  fireEvent.click(screen.getByRole('button', { name: /start|begin/i }))
  await screen.findByText('Lesson One')
}

describe('KioskStation lesson open fallback', () => {
  // Failure caught: the browser refuses the tab after the signing await, the toast has no Toaster to render in, and the tap does nothing at all.
  it('a refused tab leaves a visible "Open lesson" link with the signed URL', async () => {
    vi.stubGlobal('open', vi.fn(() => null))
    h.media.mockResolvedValue({ ok: true, data: { kind: 'video', url: 'https://files.example/lesson.mp4' } })
    await openLessonList()
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    const link = await screen.findByRole('link', { name: 'Open lesson' })
    expect(link.getAttribute('href')).toBe('https://files.example/lesson.mp4')
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toContain('noopener')
  })

  // Failure caught: a failed signing call (returned error) showed nothing, and its raw server text must never reach the kiosk screen.
  it('a failed signing call shows the fixed error, never the raw text, and the next tap clears it', async () => {
    vi.stubGlobal('open', vi.fn(() => ({ closed: false, close: vi.fn(), location: {} })))
    h.media.mockResolvedValueOnce({ ok: false, error: 'raw storage text' })
    await openLessonList()
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    expect(await screen.findByText('Could not open the lesson. Try again.')).toBeTruthy()
    expect(document.body.textContent).not.toContain('raw storage text')
    h.media.mockResolvedValueOnce({ ok: true, data: { kind: 'video', url: 'https://files.example/lesson.mp4' } })
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    await waitFor(() => expect(screen.queryByText('Could not open the lesson. Try again.')).toBeNull())
  })

  // Failure caught: a rejected signing call (network drop, deploy) showed nothing, leaked the raw error text, or left the pending blank tab open.
  it('a rejected signing call shows the fixed error without the raw text and closes the pending tab', async () => {
    const close = vi.fn()
    vi.stubGlobal('open', vi.fn(() => ({ closed: false, close, location: {} })))
    h.media.mockRejectedValueOnce(new Error('raw network text'))
    await openLessonList()
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    expect(await screen.findByText('Could not open the lesson. Try again.')).toBeTruthy()
    expect(document.body.textContent).not.toContain('raw network text')
    expect(close).toHaveBeenCalled()
  })

  // Failure caught: a slow first tap that fails after a second tap succeeded put its error (or a stale link) back on the row.
  it('an older slow request that resolves after a newer tap does not show its error', async () => {
    vi.stubGlobal('open', vi.fn(() => ({ closed: false, close: vi.fn(), location: {} })))
    let rejectFirst!: (e: unknown) => void
    h.media.mockReturnValueOnce(new Promise((_, rej) => { rejectFirst = rej }))
    h.media.mockResolvedValueOnce({ ok: true, data: { kind: 'video', url: 'https://files.example/lesson.mp4' } })
    await openLessonList()
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    await waitFor(() => expect(h.media).toHaveBeenCalledTimes(2))
    // act() flushes the rejection and every state update it causes before the negative check.
    await act(async () => { rejectFirst(new Error('late failure')) })
    expect(screen.queryByText('Could not open the lesson. Try again.')).toBeNull()
  })
})
