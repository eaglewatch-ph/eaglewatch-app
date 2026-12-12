import { describe, expect, it } from 'vitest'
import { EXPORT_METADATA_MAX_CHARS, serializeExportMetadata } from './export-metadata'

describe('serializeExportMetadata', () => {
  it('returns empty string for empty metadata', () => {
    expect(serializeExportMetadata(null)).toBe('')
    expect(serializeExportMetadata(undefined)).toBe('')
  })

  it('leaves metadata under the cap untouched', () => {
    expect(serializeExportMetadata({ a: 1 })).toBe('{"a":1}')
  })

  it('leaves metadata exactly at the cap untouched', () => {
    const json = JSON.stringify({ k: 'x'.repeat(20) })
    expect(serializeExportMetadata({ k: 'x'.repeat(20) }, json.length)).toBe(json)
  })

  it('truncates one char over the cap and marks it with the original length', () => {
    const md = { k: 'x'.repeat(20) }
    const json = JSON.stringify(md)
    const out = serializeExportMetadata(md, json.length - 1)
    expect(out).toBe(`${json.slice(0, json.length - 1)}… [truncated, ${json.length} chars]`)
  })

  it('caps a huge blob at the default limit plus the marker', () => {
    const md = { blob: 'y'.repeat(100_000) }
    const out = serializeExportMetadata(md)
    const total = JSON.stringify(md).length
    expect(out.startsWith('{"blob":"yyy')).toBe(true)
    expect(out.endsWith(`… [truncated, ${total} chars]`)).toBe(true)
    expect(out.length).toBe(EXPORT_METADATA_MAX_CHARS + `… [truncated, ${total} chars]`.length)
  })

  it('never splits a surrogate pair at the cut', () => {
    const md = { e: '😀'.repeat(10) }
    const json = JSON.stringify(md)
    // `{"e":"` is 6 chars; cut=7 would land between the halves of the first emoji.
    const out = serializeExportMetadata(md, 7)
    const body = out.slice(0, out.indexOf('… [truncated'))
    expect(body).toBe('{"e":"')
    expect(out.endsWith(`[truncated, ${json.length} chars]`)).toBe(true)
    // a cut on a boundary keeps the whole emoji
    expect(serializeExportMetadata(md, 8)).toContain('{"e":"😀…')
  })
})
