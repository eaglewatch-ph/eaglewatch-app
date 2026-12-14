import React from 'react'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard/admin/human-resources/employees/e1',
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/components/ui/load-failed-alert', () => ({ LoadFailedAlert: ({ what }: { what: string }) => <div role="alert">Couldn&apos;t load {what}</div> }))

import AccessibilityTab from '../accessibility/AccessibilityTab'

afterEach(cleanup)

const tab = (over: Record<string, unknown> = {}) =>
  render(<AccessibilityTab lastAt={null} reportCount={0} guardCode="G1" travel={null} addressHistory={[]} {...over} />)

// Failure caught: the loader ignored read errors, so a failed read showed "Last confirmation: Never · Overdue" and a count of 0 (wrong data).
describe('AccessibilityTab', () => {
  it('deny: a failed status read shows the alert, not Never / Overdue / a count', () => {
    tab({ statusFailed: true })
    expect(screen.getByText("Couldn't load the accessibility status")).toBeTruthy()
    expect(screen.queryByText('Never')).toBeNull()
    expect(screen.queryByText('Overdue')).toBeNull()
    expect(screen.queryByText('(0)')).toBeNull()
  })
  it('allow: a good read that never confirmed still says Never and Overdue', () => {
    tab()
    expect(screen.getByText('Never')).toBeTruthy()
    expect(screen.getByText('Overdue')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
  it('allow: a recent confirmation reads Up to date', () => {
    tab({ lastAt: new Date().toISOString(), reportCount: 3 })
    expect(screen.getByText('Up to date')).toBeTruthy()
    expect(screen.getByText('(3)')).toBeTruthy()
  })
})
