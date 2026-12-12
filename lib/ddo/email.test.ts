import { describe, it, expect } from 'vitest'
import { resolveDdoEmailPause, summarizeDdoEmailResults, type DdoEmailResult } from './email'

describe('resolveDdoEmailPause', () => {
  it('global pause wins over everything', () => {
    expect(resolveDdoEmailPause({ globalPaused: true, clientPaused: false, detachmentPaused: false }))
      .toEqual({ paused: true, reason: 'global' })
    expect(resolveDdoEmailPause({ globalPaused: true, clientPaused: null, detachmentPaused: null }))
      .toEqual({ paused: true, reason: 'global' })
  })
  it('detachment true pauses; detachment false force-sends even under a paused client', () => {
    expect(resolveDdoEmailPause({ globalPaused: false, clientPaused: false, detachmentPaused: true }))
      .toEqual({ paused: true, reason: 'detachment' })
    expect(resolveDdoEmailPause({ globalPaused: false, clientPaused: true, detachmentPaused: false }))
      .toEqual({ paused: false, reason: null })
  })
  it('detachment null inherits the client', () => {
    expect(resolveDdoEmailPause({ globalPaused: false, clientPaused: true, detachmentPaused: null }))
      .toEqual({ paused: true, reason: 'client' })
    expect(resolveDdoEmailPause({ globalPaused: false, clientPaused: false, detachmentPaused: null }))
      .toEqual({ paused: false, reason: null })
    expect(resolveDdoEmailPause({ globalPaused: false, clientPaused: null, detachmentPaused: null }))
      .toEqual({ paused: false, reason: null })
  })
})

describe('summarizeDdoEmailResults — paused counts', () => {
  it('counts paused by reason', () => {
    const results: DdoEmailResult[] = [
      { detachmentId: 'a', ddoId: '1', status: 'sent', to: ['x@y.com'] },
      { detachmentId: 'b', ddoId: '2', status: 'paused', reason: 'client' },
      { detachmentId: 'c', ddoId: '3', status: 'paused', reason: 'detachment' },
      { detachmentId: 'd', ddoId: '4', status: 'paused', reason: 'detachment' },
      { detachmentId: 'e', ddoId: '5', status: 'no_recipient' },
      { detachmentId: 'f', ddoId: '6', status: 'paused', reason: 'global' },
    ]
    const s = summarizeDdoEmailResults(results)
    expect(s.sent).toBe(1)
    expect(s.noRecipient).toBe(1)
    expect(s.pausedCount).toBe(4) // 1 client + 2 site + 1 global
    expect(s.pausedByClient).toBe(1)
    expect(s.pausedBySite).toBe(2)
  })
})
