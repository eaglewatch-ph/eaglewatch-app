import { describe, it, expect } from 'vitest'
import { appHostLabel, currentAppHost, VERCEL_HOST, EWIAPP_HOST } from './app-host'

describe('appHostLabel', () => {
  it('labels the two production addresses', () => {
    expect(appHostLabel('eaglewatch.vercel.app')).toBe('vercel')
    expect(appHostLabel('ewiapp.eaglewatch.ph')).toBe('ewiapp')
    expect(VERCEL_HOST).toBe('eaglewatch.vercel.app')
    expect(EWIAPP_HOST).toBe('ewiapp.eaglewatch.ph')
  })

  it('ignores case', () => {
    expect(appHostLabel('EagleWatch.Vercel.App')).toBe('vercel')
  })

  it('labels preview deployments, localhost and anything else as other', () => {
    expect(appHostLabel('eaglewatch-git-feature-x-team.vercel.app')).toBe('other')
    expect(appHostLabel('eaglewatch-abc123.vercel.app')).toBe('other')
    expect(appHostLabel('localhost')).toBe('other')
    expect(appHostLabel('127.0.0.1')).toBe('other')
    expect(appHostLabel('evil-eaglewatch.vercel.app.example.com')).toBe('other')
    expect(appHostLabel('')).toBe('other')
    expect(appHostLabel(undefined)).toBe('other')
  })
})

describe('currentAppHost', () => {
  it('reads the test environment hostname (localhost) as other', () => {
    expect(currentAppHost()).toBe('other')
  })
})
