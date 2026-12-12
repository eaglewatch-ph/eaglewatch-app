// lib/__tests__/sign-in-method.test.ts
import { describe, expect, it } from 'vitest'
import { providersFromAppMetadata, signInMethodLabel } from '../sign-in-method'

describe('providersFromAppMetadata', () => {
  it('reads provider then providers, de-duplicated', () => {
    expect(providersFromAppMetadata({ provider: 'google', providers: ['google', 'email'] })).toEqual(['google', 'email'])
  })
  it('is empty for anything unexpected', () => {
    expect(providersFromAppMetadata(undefined)).toEqual([])
    expect(providersFromAppMetadata('x')).toEqual([])
    expect(providersFromAppMetadata({ provider: 7, providers: 'google' })).toEqual([])
  })
})

describe('signInMethodLabel', () => {
  it('names the known providers', () => {
    expect(signInMethodLabel(['google'])).toBe('Google')
    expect(signInMethodLabel(['email'])).toBe('Email and password')
    expect(signInMethodLabel(['google', 'email'])).toBe('Google, Email and password')
  })
  it('capitalises an unknown provider and returns null for none', () => {
    expect(signInMethodLabel(['keycloak'])).toBe('Keycloak')
    expect(signInMethodLabel([])).toBeNull()
    expect(signInMethodLabel(undefined)).toBeNull()
  })
})
