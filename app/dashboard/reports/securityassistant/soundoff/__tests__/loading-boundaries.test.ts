import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// Next paints the SHALLOWEST newly-entered segment's loading.tsx first. A
// loading.tsx directly under soundoff/ would therefore cover /soundoff/new,
// /[id] and /[id]/edit too, flashing the tab bar (which those pages do not
// render) when they are entered from outside the segment. So: no loading.tsx at
// the soundoff root; the tab pages carry the header skeleton themselves — the
// Sound-off tab from the (tabs) route group — and the three form/detail
// segments keep their own neutral skeletons.
const ROOT = join(__dirname, '..')
const src = (rel: string) => readFileSync(join(ROOT, rel, 'loading.tsx'), 'utf8')
const HEADER = 'SoundoffInspectionHeader'

describe('sound-off loading boundaries', () => {
  it('has no loading.tsx at the soundoff segment root', () => {
    expect(existsSync(join(ROOT, 'loading.tsx'))).toBe(false)
  })

  it.each([['(tabs)'], ['inspection/mcdonalds'], ['inspection/planet-sports'], ['inspection/planet-sports/detachments']])(
    'tab page %s shows the header skeleton',
    (rel) => {
      expect(src(rel)).toContain(HEADER)
    },
  )

  it.each([['new'], ['[id]'], ['[id]/edit']])('%s has its own loading boundary with no tab bar', (rel) => {
    expect(src(rel)).not.toContain(HEADER)
  })

  it('the Sound-off page lives in the (tabs) group so its URL stays /soundoff', () => {
    expect(existsSync(join(ROOT, '(tabs)', 'page.tsx'))).toBe(true)
    expect(existsSync(join(ROOT, 'page.tsx'))).toBe(false)
  })
})
