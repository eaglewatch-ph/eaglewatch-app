import { describe, it, expect } from 'vitest'
import {
  INCIDENT_LIST_PATH,
  incidentViewPath,
  incidentShareUrl,
  viewStateForId,
} from '../incident-deeplink'

describe('incidentViewPath', () => {
  it('builds the relative ?view= deep link', () => {
    expect(incidentViewPath('abc-123')).toBe(`${INCIDENT_LIST_PATH}?view=abc-123`)
  })
  it('url-encodes the id', () => {
    expect(incidentViewPath('a b/c')).toBe(`${INCIDENT_LIST_PATH}?view=a%20b%2Fc`)
  })
})

describe('incidentShareUrl', () => {
  it('prefixes the origin', () => {
    expect(incidentShareUrl('https://app.example.com', 'xyz')).toBe(
      `https://app.example.com${INCIDENT_LIST_PATH}?view=xyz`,
    )
  })
})

describe('viewStateForId', () => {
  const records = [
    { id: 'a', status: 'unresolved' },
    { id: 'b', status: 'resolved' },
    { id: 'c', status: 'unresolved' },
    { id: 'd', status: 'email_sent' },
    { id: 'e', status: 'unresolved' },
  ]

  it('returns null for empty/nullish id', () => {
    expect(viewStateForId(records, null)).toBeNull()
    expect(viewStateForId(records, undefined)).toBeNull()
    expect(viewStateForId(records, '')).toBeNull()
  })

  it('returns null when the id is not in the visible records', () => {
    expect(viewStateForId(records, 'zzz')).toBeNull()
  })

  it('scopes orderedIds to the target incident’s status bucket, in order', () => {
    expect(viewStateForId(records, 'c')).toEqual({
      id: 'c',
      orderedIds: ['a', 'c', 'e'],
    })
  })

  it('handles a single-member bucket', () => {
    expect(viewStateForId(records, 'b')).toEqual({ id: 'b', orderedIds: ['b'] })
  })
})
