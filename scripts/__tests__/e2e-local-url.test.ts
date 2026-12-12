import { describe, expect, it } from 'vitest'
import { isLocalOrPreviewSupabaseUrl, isLocalSupabaseUrl } from '../../e2e/fixtures/local-url.mjs'

describe('isLocalSupabaseUrl', () => {
  it.each(['http://127.0.0.1:54321', 'http://localhost:54321', 'https://localhost', 'http://127.0.0.1'])(
    'accepts %s',
    (url) => expect(isLocalSupabaseUrl(url)).toBe(true),
  )

  it.each([
    'http://localhost.evil.com',
    'http://localhost.evil.com:54321',
    'http://127.0.0.1.evil.com',
    'http://evil.com/localhost',
    'http://user@evil.com#@localhost',
    'http://abcdefgh-preview.supabase.co',
    'ftp://localhost',
    'localhost:54321',
    'not a url',
    '',
    undefined,
  ])('rejects %s', (url) => expect(isLocalSupabaseUrl(url)).toBe(false))
})

describe('isLocalOrPreviewSupabaseUrl', () => {
  it.each(['http://127.0.0.1:55321', 'http://localhost:54321', 'https://abcdefgh-preview.supabase.co'])(
    'accepts %s',
    (url) => expect(isLocalOrPreviewSupabaseUrl(url)).toBe(true),
  )

  it.each([
    'http://localhost.evil.com',
    'http://127.0.0.1.evil.com',
    'https://abcdefgh.supabase.co',
    'https://evil.com/x-preview.supabase.co',
    'https://x-preview.supabase.co.evil.com',
    undefined,
  ])('rejects %s', (url) => expect(isLocalOrPreviewSupabaseUrl(url)).toBe(false))
})
