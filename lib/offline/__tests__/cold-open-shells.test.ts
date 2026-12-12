import { describe, it, expect } from 'vitest'
import { cachedDetIds } from '../cold-open-shells'

const AUG = '/dashboard/supervisors-portal/daily-reports/augmentation/new'
const OTHER = '/dashboard/reports/guard/uir/new'

describe('cachedDetIds', () => {
  it('returns det ids whose cached shell matches the given form path', () => {
    const urls = [
      `https://app.example.com${AUG}?det=d1`,
      `https://app.example.com${AUG}?det=d2`,
      `https://app.example.com${OTHER}?det=d3`,
    ]
    expect(cachedDetIds(urls, AUG)).toEqual(new Set(['d1', 'd2']))
    expect(cachedDetIds(urls, OTHER)).toEqual(new Set(['d3']))
  })

  it('ignores urls for other paths and urls without a det param', () => {
    const urls = [
      `https://app.example.com${AUG}`,
      `https://app.example.com${AUG}?foo=bar`,
      'https://app.example.com/dashboard/reports/guard/uir/new',
    ]
    expect(cachedDetIds(urls, AUG)).toEqual(new Set())
  })

  it('returns an empty set for an empty url list', () => {
    expect(cachedDetIds([], AUG)).toEqual(new Set())
  })

  it('tolerates malformed urls without throwing', () => {
    expect(cachedDetIds(['not a url', `https://x.test${AUG}?det=d9`], AUG)).toEqual(
      new Set(['d9']),
    )
  })
})
