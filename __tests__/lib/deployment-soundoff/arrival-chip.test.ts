import { describe, it, expect } from 'vitest'
import { formatArrivalChip } from '@/lib/deployment-soundoff/pill'

describe('formatArrivalChip', () => {
  it('pending, single post → plain "awaiting sound-off", warning tone', () => {
    expect(formatArrivalChip({ state: 'pending', detachmentName: 'Store 126', isRedeployment: false }))
      .toEqual({ label: 'awaiting sound-off', tone: 'warning' })
  })

  it('pending, redeployment → "awaiting · <det>"', () => {
    expect(formatArrivalChip({ state: 'pending', detachmentName: 'Store B', isRedeployment: true }))
      .toEqual({ label: 'awaiting · Store B', tone: 'warning' })
  })

  it('overdue, single post → plain "overdue", danger tone', () => {
    expect(formatArrivalChip({ state: 'overdue', detachmentName: 'McDo 1026', isRedeployment: false }))
      .toEqual({ label: 'overdue', tone: 'danger' })
  })

  it('overdue, redeployment → "overdue · <det>"', () => {
    expect(formatArrivalChip({ state: 'overdue', detachmentName: 'Store B', isRedeployment: true }))
      .toEqual({ label: 'overdue · Store B', tone: 'danger' })
  })

  it('redeployment with null detachmentName falls back to plain label', () => {
    expect(formatArrivalChip({ state: 'pending', detachmentName: null, isRedeployment: true }))
      .toEqual({ label: 'awaiting sound-off', tone: 'warning' })
  })

  it('overdue, redeployment with null detachmentName falls back to plain label', () => {
    expect(formatArrivalChip({ state: 'overdue', detachmentName: null, isRedeployment: true }))
      .toEqual({ label: 'overdue', tone: 'danger' })
  })
})
