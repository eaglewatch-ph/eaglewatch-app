// __tests__/components/admin/queue-page/tokens.test.ts
import { describe, it, expect } from 'vitest'
import {
  STATUS_PILL_TONES,
  STATUS_LABELS,
  STATUS_DEFINITIONS,
  METRIC_TONES,
  ACTION_BUTTON_TONES,
  type StatusTone,
} from '@/components/admin/queue-page/tokens'

describe('tokens', () => {
  const allStatuses: StatusTone[] = ['pending', 'acknowledged', 'approved', 'flagged', 'cancelled']

  it('every status has a pill tone', () => {
    for (const s of allStatuses) expect(STATUS_PILL_TONES[s]).toBeTruthy()
  })
  it('every status has a label', () => {
    for (const s of allStatuses) expect(STATUS_LABELS[s]).toBeTruthy()
  })
  it('every status has a definition', () => {
    for (const s of allStatuses) expect(STATUS_DEFINITIONS[s]).toBeTruthy()
  })
  it('pill tone strings are non-trivial Tailwind class strings', () => {
    for (const s of allStatuses) {
      expect(STATUS_PILL_TONES[s]).toMatch(/^bg-\S+ text-\S+/)
    }
  })
  it('exposes all three metric tones', () => {
    expect(METRIC_TONES.neutral).toBeTruthy()
    expect(METRIC_TONES.yellow).toBeTruthy()
    expect(METRIC_TONES.red).toBeTruthy()
  })
  it('exposes all three action button tones', () => {
    expect(ACTION_BUTTON_TONES.primary).toBeTruthy()
    expect(ACTION_BUTTON_TONES.warning).toBeTruthy()
    expect(ACTION_BUTTON_TONES.neutral).toBeTruthy()
  })
})
