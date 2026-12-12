import { describe, it, expect } from 'vitest'
import { wordDiff } from '../word-diff'

const after = (segs: ReturnType<typeof wordDiff>) => segs.filter((s) => s.kind !== 'removed').map((s) => s.text).join('')
const before = (segs: ReturnType<typeof wordDiff>) => segs.filter((s) => s.kind !== 'added').map((s) => s.text).join('')

describe('wordDiff', () => {
  it('marks removed and added words; each side rebuilds EXACTLY', () => {
    const segs = wordDiff('guard seen sleep', 'The guard was seen sleeping.')
    expect(segs.map((s) => s.kind)).toContain('added')
    expect(segs.map((s) => s.kind)).toContain('removed')
    expect(after(segs)).toBe('The guard was seen sleeping.')
    expect(before(segs)).toBe('guard seen sleep')
  })
  it('keeps newlines and repeated spaces on both sides (multi-line narratives)', () => {
    const b = 'Line one\nline two  here'
    const a = 'Line one.\nLine two here.'
    const segs = wordDiff(b, a)
    expect(after(segs)).toBe(a)
    expect(before(segs)).toBe(b)
  })
  it('identical text is one same segment', () => {
    expect(wordDiff('ok text', 'ok text')).toEqual([{ kind: 'same', text: 'ok text' }])
  })
  it('empty before is a single added segment', () => {
    expect(wordDiff('', 'New text')).toEqual([{ kind: 'added', text: 'New text' }])
  })
})
