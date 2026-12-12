import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { findings } from '../check-legacy-paths.mjs'

// This file lives under scripts/__tests__/, which check-legacy-paths.mjs
// itself scans. Test inputs are assembled from string PARTS rather than
// typed as one contiguous literal, so this file's own source text never
// contains an unmarked reference to a moved route — the guard would
// otherwise flag its own test fixtures. The runtime VALUES reconstruct the
// full paths, which is what findings() actually sees below.
const OLD_AUGMENTATION = '/dashboard/admin/' + 'daily-reports'
const OLD_POST_PROPOSALS = '/dashboard/admin/clients/' + 'post-proposals'
const SA_BASE = '/dashboard/reports/' + 'securityassistant'
const OLD_SA_SOUNDOFF = '/dashboard/reports/' + 'sa-soundoff'
const OTHER_ROUTE = '/dashboard/supervisors-portal/' + 'daily-reports'

describe('legacy-paths matcher', () => {
  it('flags both moved routes, not the supervisor portal', () => {
    const src = [`a='${OLD_AUGMENTATION}'`, `b='${OLD_POST_PROPOSALS}'`, `c='${OTHER_ROUTE}'`].join('\n')
    expect(findings('x.ts', src).map((f) => f.line)).toEqual([1, 2])
  })

  it('honours a reasoned marker, not a bare one', () => {
    expect(findings('x.ts', `'${OLD_AUGMENTATION}' // legacy-path-ok: redirect test`)).toEqual([])
    expect(findings('x.ts', `'${OLD_AUGMENTATION}' // legacy-path-ok:`)).toHaveLength(1)
  })

  it('flags the three moved SA inspection LIST urls, not their detail/new pages', () => {
    const src = [
      `'${SA_BASE}/mcdonalds/inspection'`,
      `'${SA_BASE}/planet-sports/inspection?sa_id=1'`,
      `\`${SA_BASE}/planet-sports/inspection/det\``,
      `'${SA_BASE}/mcdonalds/inspection/new'`,
      `\`${SA_BASE}/planet-sports/inspection/\${id}\``,
      `'${SA_BASE}/planet-sports/inspection/det/new'`,
    ].join('\n')
    expect(findings('x.ts', src).map((f) => f.line)).toEqual([1, 2, 3])
  })

  it('flags the retired SA sound-off list and form, not a longer segment', () => {
    const src = [
      `'${OLD_SA_SOUNDOFF}'`,
      `'${OLD_SA_SOUNDOFF}/new'`,
      `'${OLD_SA_SOUNDOFF}s'`, // a different segment — must NOT match
      `'${OLD_SA_SOUNDOFF}-archive'`, // a different segment — must NOT match
    ].join('\n')
    expect(findings('x.ts', src).map((f) => f.line)).toEqual([1, 2])
  })

  it('the planted fixture reports exactly 6', () => {
    const fixturePath = 'scripts/__fixtures__/legacy-paths/planted.ts'
    const text = readFileSync(fixturePath, 'utf8')
    expect(findings(fixturePath, text)).toHaveLength(6)
  })
})
