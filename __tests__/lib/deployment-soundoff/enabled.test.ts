import { describe, it, expect, afterEach } from 'vitest'
import { isArrivalSoundoffGloballyEnabled, isArrivalSoundoffEnabledForDetachment } from '@/lib/deployment-soundoff/enabled'

afterEach(() => { delete process.env.ARRIVAL_SOUNDOFF_ENABLED })

describe('arrival sound-off gating', () => {
  it('global flag off unless ARRIVAL_SOUNDOFF_ENABLED === "true"', () => {
    expect(isArrivalSoundoffGloballyEnabled()).toBe(false)
    process.env.ARRIVAL_SOUNDOFF_ENABLED = 'true'
    expect(isArrivalSoundoffGloballyEnabled()).toBe(true)
    process.env.ARRIVAL_SOUNDOFF_ENABLED = '1'
    expect(isArrivalSoundoffGloballyEnabled()).toBe(false) // strict 'true' only
  })

  it('per-detachment requires BOTH global flag and the detachment flag', () => {
    expect(isArrivalSoundoffEnabledForDetachment(true)).toBe(false) // global off
    process.env.ARRIVAL_SOUNDOFF_ENABLED = 'true'
    expect(isArrivalSoundoffEnabledForDetachment(true)).toBe(true)
    expect(isArrivalSoundoffEnabledForDetachment(false)).toBe(false)
    expect(isArrivalSoundoffEnabledForDetachment(null)).toBe(false)
  })
})
