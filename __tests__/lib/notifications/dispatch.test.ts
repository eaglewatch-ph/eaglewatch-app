import { describe, it, expect } from 'vitest'
import { dispatchGate, emailPolicyFromMeta } from '@/lib/notifications/dispatch'

const base = { killSwitchActive: false, enabled: true, retain: false, routeViaRegistry: true }

describe('dispatchGate', () => {
  it('kill-switch active => legacy (full revert, even if enabled+routed)', () => {
    expect(dispatchGate({ ...base, killSwitchActive: true })).toBe('legacy')
  })
  it('disabled => skip', () => {
    expect(dispatchGate({ ...base, enabled: false })).toBe('skip')
  })
  it('not routed => legacy', () => {
    expect(dispatchGate({ ...base, routeViaRegistry: false })).toBe('legacy')
  })
  it('retain audience => legacy', () => {
    expect(dispatchGate({ ...base, retain: true })).toBe('legacy')
  })
  it('enabled + routed + not-retain => resolve', () => {
    expect(dispatchGate(base)).toBe('resolve')
  })
  it('kill-switch active precedes the enabled check (disabled+killed => legacy not skip)', () => {
    expect(dispatchGate({ ...base, killSwitchActive: true, enabled: false })).toBe('legacy')
  })
})

describe('emailPolicyFromMeta', () => {
  it('surfaces channels + throttle + cap from the registry row', () => {
    expect(emailPolicyFromMeta({
      channels: ['in_app', 'email'], email_throttle_seconds: 14400, email_fanout_cap: 50,
    })).toEqual({ channels: ['in_app', 'email'], emailThrottleSeconds: 14400, emailFanoutCap: 50 })
  })
  it('normalizes missing throttle/cap to null', () => {
    expect(emailPolicyFromMeta({ channels: ['in_app'] })).toEqual({
      channels: ['in_app'], emailThrottleSeconds: null, emailFanoutCap: null,
    })
  })
  it('degrades a malformed channels value to in_app-only (never emails by accident)', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(emailPolicyFromMeta({ channels: 'email' as any }).channels).toEqual(['in_app'])
  })
})
