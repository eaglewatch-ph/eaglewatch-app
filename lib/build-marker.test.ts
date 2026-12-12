import { describe, it, expect } from 'vitest'
import { buildMarker } from './build-marker'

const SHA = 'a'.repeat(40)

describe('buildMarker', () => {
  it('joins the commit sha and the deployment host', () => {
    expect(buildMarker({ VERCEL_GIT_COMMIT_SHA: SHA, VERCEL_URL: 'ewi-abc123-team.vercel.app' })).toBe(
      `${SHA}:ewi-abc123-team.vercel.app`,
    )
  })

  it('strips a scheme and trailing slash from VERCEL_URL', () => {
    expect(buildMarker({ VERCEL_GIT_COMMIT_SHA: SHA, VERCEL_URL: 'https://ewi-abc.vercel.app/' })).toBe(
      `${SHA}:ewi-abc.vercel.app`,
    )
  })

  it('falls back to unknown for each missing or empty part', () => {
    expect(buildMarker({})).toBe('unknown:unknown')
    expect(buildMarker({ VERCEL_GIT_COMMIT_SHA: '', VERCEL_URL: '  ' })).toBe('unknown:unknown')
    expect(buildMarker({ VERCEL_GIT_COMMIT_SHA: SHA })).toBe(`${SHA}:unknown`)
    expect(buildMarker({ VERCEL_URL: 'x.vercel.app' })).toBe('unknown:x.vercel.app')
  })
})
