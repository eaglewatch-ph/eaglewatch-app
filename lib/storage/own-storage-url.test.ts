import { describe, it, expect } from 'vitest'
import { isOwnStorageUrl } from './own-storage-url'

const BASE = 'https://abcd.supabase.co'

describe('isOwnStorageUrl — only this project\'s Supabase Storage objects', () => {
  it.each([
    'https://abcd.supabase.co/storage/v1/object/public/photos/u1/a.jpg',
    'https://abcd.supabase.co/storage/v1/object/sign/photos/u1/a.jpg?token=x',
  ])('accepts %s', (u) => expect(isOwnStorageUrl(u, BASE)).toBe(true))

  it.each([
    ['another host', 'https://evil.example/storage/v1/object/public/a.jpg'],
    ['a look-alike subdomain', 'https://abcd.supabase.co.evil.example/storage/v1/object/public/a.jpg'],
    ['another project', 'https://zzzz.supabase.co/storage/v1/object/public/a.jpg'],
    ['plain http downgrade', 'http://abcd.supabase.co/storage/v1/object/public/a.jpg'],
    ['another port', 'https://abcd.supabase.co:8443/storage/v1/object/public/a.jpg'],
    ['credentials', 'https://user:pw@abcd.supabase.co/storage/v1/object/public/a.jpg'],
    ['a non-storage path', 'https://abcd.supabase.co/rest/v1/employees'],
    ['dot-dot out of storage', 'https://abcd.supabase.co/storage/v1/object/../../auth/v1/admin/users'],
    ['cloud metadata', 'http://169.254.169.254/latest/meta-data/'],
    ['a relative path', '/storage/v1/object/public/a.jpg'],
    ['garbage', 'not a url'],
  ])('rejects %s', (_l, u) => expect(isOwnStorageUrl(u, BASE)).toBe(false))

  it('rejects everything when the project URL is unset', () => {
    expect(isOwnStorageUrl('https://abcd.supabase.co/storage/v1/object/public/a.jpg', undefined)).toBe(false)
  })

  it('works for the local stack (http + port)', () => {
    expect(isOwnStorageUrl('http://127.0.0.1:54321/storage/v1/object/public/photos/a.jpg', 'http://127.0.0.1:54321')).toBe(true)
  })
})
