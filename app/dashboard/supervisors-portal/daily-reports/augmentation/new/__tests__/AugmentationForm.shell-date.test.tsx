import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

// A shell saved offline carries the day it was rendered (issue #2242): the start date (and an end that follows it) takes the
// day the phone says it is, flagged, until the supervisor touches a date. A prefilled date is never moved.
vi.mock('../../../actions', () => ({ submitAugmentationReport: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), useSearchParams: () => new URLSearchParams() }))
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline: () => true, useOnlineStatus: () => true }))
vi.mock('@/lib/offline/queue', () => ({ enqueue: vi.fn(async () => {}), noteSaveSucceeded: vi.fn() }))
vi.mock('@/lib/offline/queued-toast', () => ({ showQueuedToast: vi.fn() }))
vi.mock('@/lib/monitoring/use-submit-telemetry', () => ({ useSubmitTelemetry: () => () => ({ set: () => {}, flush: () => {} }) }))
vi.mock('@/components/reports/LocationCapture', () => ({ default: () => null }))
vi.mock('@/components/reports/DetachmentPicker', () => ({ default: () => null }))
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => null }))
vi.mock('@/components/augmentation/DuplicateAugmentationWarning', () => ({ default: () => null }))
import AugmentationForm from '../AugmentationForm'

// Rendered on the 14th at 10:00 PHT; the phone opens it on the 16th at 10:00 PHT.
const RENDERED_MS = Date.parse('2026-11-14T02:00:00Z')
const NOW_MS = Date.parse('2026-11-16T02:00:00Z')
const NOTE = /Date set from this phone's clock/
const start = () => document.querySelector('input[name="reportDate"]') as HTMLInputElement
const end = () => document.querySelector('input[name="endDate"]') as HTMLInputElement
const renderForm = (over: Partial<React.ComponentProps<typeof AugmentationForm>> = {}) =>
  render(<AugmentationForm detachmentId="d1" detachmentName="Post A" userId="u1" defaultReportDate="2026-11-14" defaultsToToday serverNowMs={RENDERED_MS} {...over} />)

beforeEach(() => {
  window.localStorage.clear()
  vi.spyOn(Date, 'now').mockImplementation(() => NOW_MS)
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

describe('AugmentationForm — shell saved offline', () => {
  it('a pristine start and end move to the phone day, with the note', async () => {
    renderForm()
    await waitFor(() => expect(start().value).toBe('2026-11-16'))
    expect(end().value).toBe('2026-11-16')
    expect(screen.getByText(NOTE)).toBeTruthy()
  })

  it('a fresh shell keeps the server date, no note', async () => {
    renderForm({ defaultReportDate: '2026-11-16', serverNowMs: NOW_MS - 60_000 })
    await new Promise((r) => setTimeout(r, 30))
    expect(start().value).toBe('2026-11-16')
    expect(screen.queryByText(NOTE)).toBeNull()
  })

  it('a prefilled (quick-repeat) date is never moved', async () => {
    renderForm({ defaultReportDate: '2026-11-10', defaultEndDate: '2026-11-12', defaultsToToday: false })
    await new Promise((r) => setTimeout(r, 30))
    expect(start().value).toBe('2026-11-10')
    expect(end().value).toBe('2026-11-12')
    expect(screen.queryByText(NOTE)).toBeNull()
  })

  it('a start date the supervisor set stays, and so does the end that followed it', async () => {
    renderForm()
    await waitFor(() => expect(start().value).toBe('2026-11-16'))
    fireEvent.change(start(), { target: { value: '2026-11-20' } })
    await new Promise((r) => setTimeout(r, 30))
    expect(start().value).toBe('2026-11-20')
    expect(end().value).toBe('2026-11-20')
    expect(screen.queryByText(NOTE)).toBeNull()
  })

  it('an end date the supervisor set stays while the start still follows the phone', async () => {
    renderForm()
    await waitFor(() => expect(start().value).toBe('2026-11-16'))
    fireEvent.change(end(), { target: { value: '2026-11-18' } })
    expect(end().value).toBe('2026-11-18')
    expect(start().value).toBe('2026-11-16')
  })

  it('a prefilled end date is kept when the start follows the phone and it is still later', async () => {
    renderForm({ defaultEndDate: '2026-11-19' })
    await waitFor(() => expect(start().value).toBe('2026-11-16'))
    expect(end().value).toBe('2026-11-19')
  })
})
