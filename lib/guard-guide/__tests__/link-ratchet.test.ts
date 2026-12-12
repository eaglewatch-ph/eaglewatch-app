// Ratchet: no file under app/ or components/ calls canReachGuide( directly. A link to the Guard Guide must go
// through canShowGuideLink (lib/guard-guide/link-visibility.ts), which adds the admin section check
// (`reports-guard`) that canReachGuide alone lacks. The guard-home bottom bar used the bare call and showed a
// restricted admin a link that redirected.
//
// Second ratchet: no source file under app/, components/ or lib/ may contain the literal guide path unless
// it is on an explicit allow-list naming its gate. A new entry point (button, nav item, card, dashboard action)
// that hard-codes the path without going through canShowGuideLink / requiresGuide fails here and must be added
// deliberately. Third: the GUARD_GUIDE_PATH constant (lib/guard-guide/paths.ts, re-exported by components/nav/portal-nav-config.tsx) is the same
// path under another name, so a file that references the identifier is held to the same allow-list.
import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

const ROOT = process.cwd()

/** Files allowed to call canReachGuide( directly, each with the reason. */
const EXEMPT: Record<string, string> = {
  'app/dashboard/reports/guard/guide/page.tsx':
    'the guide home is the destination: it runs requireSectionViewPage first, then this role + switch gate',
  'app/dashboard/reports/guard/guide/[sectionId]/page.tsx':
    'the guide section page is the destination: same gate order as the home',
}

/** Files allowed to contain the literal guide path, each with the gate that hides the link from viewers who cannot open it. */
const PATH_LITERAL = '/dashboard/reports/guard/guide'
// SUPERVISOR_GUIDE_HREF is the same path plus the #for-supervisors anchor: a user of it is held to the same list.
const PATH_CONST = 'GUARD_GUIDE_PATH|SUPERVISOR_GUIDE_HREF'
const LITERAL_ALLOWED: Record<string, string> = {
  'app/dashboard/reports/guard/guide/page.tsx': 'the destination (home): requireSectionViewPage + canReachGuide; links to itself and its sections',
  'app/dashboard/reports/guard/guide/[sectionId]/page.tsx': 'the destination (section): same gate order; its Back link points at the home',
  'components/guard-guide/GuideIndex.tsx': 'rendered only by the guide home, after its gates: links to the guide\'s own topics',
  'components/guard-guide/GuideChanges.tsx': 'rendered only by the guide home, after its gates: links the "What changed" lines to the viewer\'s own topics',
  'components/guard-guide/GuideAdminBar.tsx': 'rendered only by the guide home, only for the admin tier, after its gates',
  'components/guard-guide/GuideTopicNav.tsx': 'rendered only by the guide section page, after its gates: links to the guide\'s own topics',
  'components/guard-guide/blocks/TopicLinkBlock.tsx': 'rendered by GuideBlocks (a guide page, after its gates) only for a topic in the viewer\'s own list',
  'components/guard-home/GuardHomeBottomBar.tsx': 'rendered only with showGuide, which app/dashboard/reports/guard/page.tsx takes from canShowGuideLink',
  'components/sa-home/SAHomeBottomBar.tsx': 'links SUPERVISOR_GUIDE_HREF; rendered only with showGuide, which SaHomeView takes from canShowGuideLink',
  'components/nav/portal-nav-config.tsx': 're-exports and uses GUARD_GUIDE_PATH / SUPERVISOR_GUIDE_HREF: the supervisors-portal layout hides the row via guideHiddenPaths(canShowGuideLink(...))',
  'lib/nav/admin-nav.ts': 'the Guard / Supervisor / Security Assistant group guide items all carry requiresGuide: true, filtered by lib/nav/visibility.ts (guideVisible)',
  'lib/nav/visibility.ts': 'uses GUARD_GUIDE_PATH only to keep the guide page from lighting every group that links to it (guideOwnerLabel); builds no link',
  'components/offline/OfflineGuideReader.tsx': 'rendered only after a successful authorised check of the saved guide (an admitted record); the button is the live guide, whose own gates apply',
  'lib/offline/guide-store.ts': 'uses GUARD_GUIDE_PATH only to read a section id out of a guide URL (parseGuideTarget); builds no link',
  'lib/guard-guide/paths.ts': 'defines GUARD_GUIDE_PATH / SUPERVISOR_GUIDE_HREF: constants only, no link',
  'lib/nav/breadcrumbs/page-routes.generated.ts': 'generated route registry (breadcrumb lookup), not an entry point',
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name === '.next' || name === '__tests__') return []
    const p = join(dir, name)
    if (statSync(p).isDirectory()) return walk(p)
    return /\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name) ? [p] : []
  })
}
const rel = (p: string) => relative(ROOT, p).split(sep).join('/')

const files = [...walk(join(ROOT, 'app')), ...walk(join(ROOT, 'components'))]
const libFiles = walk(join(ROOT, 'lib'))
const navFiles = libFiles.filter((f) => rel(f).startsWith('lib/nav/'))
const scanned = [...files, ...libFiles]
const literalFiles = scanned
  .filter((f) => readFileSync(f, 'utf8').includes(PATH_LITERAL))
  .map(rel)
  .sort()
// Files that reference the exported constant (the defining file is also the literal's allow-listed home).
const constFiles = scanned
  .filter((f) => new RegExp(`\\b(?:${PATH_CONST})\\b`).test(readFileSync(f, 'utf8')))
  .map(rel)
  .sort()
const callers = files.filter((f) => /\bcanReachGuide\(/.test(readFileSync(f, 'utf8'))).map(rel).sort()

describe('Guard Guide link ratchet', () => {
  it('scans the tree (anti-blindness: a broken walk must not pass with zero files)', () => {
    expect(files.length).toBeGreaterThan(500)
    expect(files.map(rel)).toContain('app/dashboard/reports/guard/guide/page.tsx')
  })

  it('only the guide pages call canReachGuide( directly; everything else uses canShowGuideLink', () => {
    expect(callers.filter((f) => !(f in EXEMPT))).toEqual([])
  })

  it('scans all of lib/ too (anti-blindness)', () => {
    expect(navFiles.map(rel)).toContain('lib/nav/admin-nav.ts')
    expect(libFiles.map(rel)).toContain('lib/dashboard/health/cards/compliance-scorecard.ts')
    expect(libFiles.map(rel)).toContain('lib/dashboard/actions/uirs-open.ts')
  })

  it('only allow-listed files contain the literal guide path; any other entry point must go through canShowGuideLink', () => {
    expect(literalFiles.filter((f) => !(f in LITERAL_ALLOWED))).toEqual([])
  })

  it('only allow-listed files reference GUARD_GUIDE_PATH / SUPERVISOR_GUIDE_HREF; any other user must go through canShowGuideLink', () => {
    // Anti-blindness: an in-place rename of the constant must fail here, not leave the scan matching nothing.
    expect(constFiles).toContain('lib/guard-guide/paths.ts')
    expect(constFiles.filter((f) => !(f in LITERAL_ALLOWED))).toEqual([])
  })

  it('every literal-path allow-list entry still contains the path (a stale entry is deleted)', () => {
    for (const f of Object.keys(LITERAL_ALLOWED)) expect([...literalFiles, ...constFiles], `${f} no longer contains the guide path`).toContain(f)
  })

  it('every exemption is still needed (a stale entry is deleted, not left to widen the hole)', () => {
    for (const f of Object.keys(EXEMPT)) expect(callers, `${f} no longer calls canReachGuide(`).toContain(f)
  })
})
