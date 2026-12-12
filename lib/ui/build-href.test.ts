import { describe, it, expect } from 'vitest'
import { buildHrefWithParams } from './build-href'

describe('buildHrefWithParams', () => {
  it('merges params and overrides into a query string', () => {
    const href = buildHrefWithParams('/records', { q: 'jaro', page: '1' }, { page: '2' })
    expect(href).toBe('/records?q=jaro&page=2')
  })

  it('override wins over the same key in params', () => {
    const href = buildHrefWithParams('/records', { page: '1' }, { page: '5' })
    expect(href).toBe('/records?page=5')
  })

  it('drops undefined and empty-string values from the output', () => {
    const href = buildHrefWithParams('/records', { q: 'jaro', det: '', type: undefined }, { page: '2' })
    expect(href).toBe('/records?q=jaro&page=2')
  })

  it('an override can drop an inherited param by setting it to undefined or empty', () => {
    const href = buildHrefWithParams('/records', { q: 'jaro', page: '1' }, { q: undefined })
    expect(href).toBe('/records?page=1')
  })

  it('URL-encodes values', () => {
    const href = buildHrefWithParams('/records', {}, { q: 'a b&c=d' })
    expect(href).toBe('/records?q=a%20b%26c%3Dd')
  })

  it('renders no "?" when there are no params left', () => {
    expect(buildHrefWithParams('/records', {}, {})).toBe('/records')
    expect(buildHrefWithParams('/records', { q: '' }, {})).toBe('/records')
  })
})
