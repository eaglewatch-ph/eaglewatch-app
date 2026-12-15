import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { TrainingReadError } from '@/lib/training/read-error'

// A read error on the training home used to fall through `home?.overallPct ?? 0`: the guard's
// home card said "0% · Required modules in progress" as if all progress were lost.
const h = vi.hoisted(() => ({ load: vi.fn() }))
vi.mock('@/app/dashboard/training/loader', () => ({ getGuardPortalHome: h.load }))

import TrainingCard from '../cards/TrainingCard'

const ctx = { previewEmployeeId: null } as never

afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('guard-home TrainingCard', () => {
  it('a training read error shows a dash and "Couldn\'t load", never 0%', async () => {
    h.load.mockRejectedValue(new TrainingReadError('training_lesson_progress'))
    render(await TrainingCard({ ctx }))
    expect(screen.getByText(/Couldn't load your training/)).toBeTruthy()
    expect(screen.queryByText(/0%/)).toBeNull()
    expect(screen.getByRole('link', { name: /Open training/ }).getAttribute('href')).toBe('/dashboard/training')
  })

  it('any other error keeps propagating', async () => {
    h.load.mockRejectedValue(new Error('boom'))
    await expect(TrainingCard({ ctx })).rejects.toThrow('boom')
  })
})
