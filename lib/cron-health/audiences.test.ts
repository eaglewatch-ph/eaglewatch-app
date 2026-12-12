import { describe, it, expect } from 'vitest'
import {
  CRON_AUDIENCE_PRESETS,
  CRON_AUDIENCE_PRESET_KEYS,
  isCronAudiencePreset,
  audienceTargetsForPreset,
  parseChannels,
} from './audiences'

describe('cron audience presets', () => {
  it('every preset includes the owner so an alert never resolves to nobody', () => {
    for (const key of CRON_AUDIENCE_PRESET_KEYS) {
      expect(CRON_AUDIENCE_PRESETS[key].some((t) => t.t === 'owner')).toBe(true)
    }
  })

  it('department presets target the matching admin classification', () => {
    expect(CRON_AUDIENCE_PRESETS.deployment).toContainEqual({ t: 'class_admin', c: 'deployment' })
    expect(CRON_AUDIENCE_PRESETS.hr).toContainEqual({ t: 'class_admin', c: 'hr' })
  })

  it('isCronAudiencePreset accepts known keys and rejects unknown/empty', () => {
    expect(isCronAudiencePreset('manhour')).toBe(true)
    expect(isCronAudiencePreset('human-resources')).toBe(false) // section key, not a classification
    expect(isCronAudiencePreset('')).toBe(false)
    expect(isCronAudiencePreset(null)).toBe(false)
  })

  it('audienceTargetsForPreset returns undefined for unset/unknown (⇒ registry default)', () => {
    expect(audienceTargetsForPreset('')).toBeUndefined()
    expect(audienceTargetsForPreset('nope')).toBeUndefined()
    expect(audienceTargetsForPreset('owner_only')).toEqual([{ t: 'owner' }])
  })
})

describe('parseChannels', () => {
  it('returns undefined for unset/blank/invalid (⇒ registry default = both)', () => {
    expect(parseChannels(undefined)).toBeUndefined()
    expect(parseChannels('')).toBeUndefined()
    expect(parseChannels('sms')).toBeUndefined()
  })
  it('parses single channels', () => {
    expect(parseChannels('in_app')).toEqual(['in_app'])
    expect(parseChannels('email')).toEqual(['email'])
  })
  it('parses + canonicalises both (dedup, in_app before email)', () => {
    expect(parseChannels('email,in_app')).toEqual(['in_app', 'email'])
    expect(parseChannels('in_app,in_app')).toEqual(['in_app'])
  })
  it('keeps the valid token(s) when a comma list has one bad token', () => {
    // realistic hand-edited-DB shape: drop the junk, keep what parses
    expect(parseChannels('sms,email')).toEqual(['email'])
    expect(parseChannels('in_app, bogus')).toEqual(['in_app'])
  })
})
