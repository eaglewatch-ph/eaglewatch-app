import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook } from '@testing-library/react'

const trackClientEvent = vi.fn()
vi.mock('@/lib/monitoring/track-event', () => ({
  trackClientEvent: (...a: unknown[]) => trackClientEvent(...a),
}))
vi.mock('@/lib/offline/use-online-status', () => ({ useOnlineStatus: () => true }))

import { useSubmitTelemetry } from '@/lib/monitoring/use-submit-telemetry'

function start(form = 'sa-soundoff') {
  const { result } = renderHook(() => useSubmitTelemetry(form))
  return result.current()
}

/** The payload of the Nth `sa-form-submit` call. */
function payload(n = 0) {
  return trackClientEvent.mock.calls[n][1] as Record<string, unknown>
}

beforeEach(() => { trackClientEvent.mockClear() })

describe('useSubmitTelemetry', () => {
  it('sends nothing until flush()', () => {
    const submit = start()
    submit.set('error')
    expect(trackClientEvent).not.toHaveBeenCalled()
  })

  it('defaults the outcome to ok and tags the form + online status', () => {
    start('guard-uir').flush()
    expect(trackClientEvent).toHaveBeenCalledTimes(1)
    expect(trackClientEvent.mock.calls[0][0]).toBe('sa-form-submit')
    expect(payload()).toMatchObject({ form: 'guard-uir', outcome: 'ok', online: true })
    expect(typeof payload().ms).toBe('number')
  })

  it('reports the last outcome set before flush', () => {
    const submit = start()
    submit.set('queued')
    submit.set('error')
    submit.flush()
    expect(payload()).toMatchObject({ outcome: 'error' })
  })

  // The invariant that lets a hard-navigation form (guard sound-off) flush
  // before window.location.assign AND keep the uniform flush() in `finally`.
  it('flush() is idempotent — a second call is a no-op', () => {
    const submit = start()
    submit.flush()
    submit.flush()
    submit.flush()
    expect(trackClientEvent).toHaveBeenCalledTimes(1)
  })

  it('ignores an outcome set after the first flush', () => {
    const submit = start()
    submit.flush()
    submit.set('error')
    submit.flush()
    expect(trackClientEvent).toHaveBeenCalledTimes(1)
    expect(payload()).toMatchObject({ outcome: 'ok' })
  })

  it('gives each attempt its own independent timer and outcome', () => {
    const { result } = renderHook(() => useSubmitTelemetry('sa-soundoff'))
    const first = result.current()
    const second = result.current()
    first.set('blocked')
    first.flush()
    second.flush()
    expect(trackClientEvent).toHaveBeenCalledTimes(2)
    expect(payload(0)).toMatchObject({ outcome: 'blocked' })
    expect(payload(1)).toMatchObject({ outcome: 'ok' })
  })
})
