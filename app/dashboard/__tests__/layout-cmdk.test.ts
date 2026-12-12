import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (rel: string) => readFileSync(join(process.cwd(), rel), 'utf8')
const DASHBOARD = read('app/dashboard/layout.tsx')
const ADMIN = read('app/dashboard/admin/layout.tsx')

// The palette is mounted ONCE, in the dashboard layout, for every role. These
// are source-shape checks because the layout is an async server component that
// cannot be rendered in jsdom.
describe('app/dashboard/layout.tsx mounts Cmd-K', () => {
  it('imports the provider and the lazy dialog', () => {
    expect(DASHBOARD).toMatch(/import \{ CmdKProvider \} from '@\/components\/cmdk\/CmdKProvider'/)
    expect(DASHBOARD).toMatch(/import \{ CmdKDialogLazy \} from '@\/components\/cmdk\/CmdKDialogLazy'/)
  })

  it('renders exactly one provider, keyed by identity so an impersonation swap remounts it', () => {
    expect(DASHBOARD.match(/<CmdKProvider\b/g)).toHaveLength(1)
    expect(DASHBOARD).toContain('key={profile')
    expect(DASHBOARD).toMatch(/<CmdKProvider[^>]*key=\{profile/)
    // The single-key switch is seeded per person too (impersonation swaps the profile without a reload).
    expect(DASHBOARD).toMatch(/<SingleKeyShortcutsProvider[^>]*key=\{profile/)
    // ...and saves only the signed-in person's own row, never while viewing as someone else (like the sidebar providers).
    const skp = DASHBOARD.match(/<SingleKeyShortcutsProvider\b[^>]*>/)![0]
    expect(skp).toContain("ownerId={profile?.id ?? ''}")
    expect(skp).toContain('persist={persistPrefs}')
    expect(DASHBOARD.indexOf('const persistPrefs')).toBeGreaterThan(-1)
    expect(DASHBOARD.indexOf('const persistPrefs')).toBeLessThan(DASHBOARD.indexOf('<SingleKeyShortcutsProvider'))
  })

  it('renders exactly one lazy dialog', () => {
    expect(DASHBOARD.match(/<CmdKDialogLazy\b/g)).toHaveLength(1)
  })

  it('never imports the dialog stack eagerly', () => {
    // Match the full quoted specifier: '@/components/cmdk/CmdKDialogLazy' must pass.
    for (const spec of [
      '@/components/ui/command',
      '@/components/cmdk/CmdKDialog',
      'cmdk',
      '@radix-ui/react-dialog',
    ]) {
      expect(DASHBOARD, spec).not.toContain(`'${spec}'`)
      expect(DASHBOARD, spec).not.toContain(`"${spec}"`)
    }
  })

  it('makes <main> programmatically focusable (the palette returns focus there)', () => {
    expect(DASHBOARD).toMatch(/<main id="main-content"[^>]*tabIndex=\{-1\}/)
  })

  it('does not read pinned sites on every render (the palette fetches them when it opens)', () => {
    expect(DASHBOARD).not.toContain('getPinnedDetachmentIds')
    expect(DASHBOARD).not.toContain('pinnedDetachmentIds')
    expect(DASHBOARD).not.toContain('lib/dashboard/actions/my-sites')
  })

  it('shows the top-bar Search to every role: no showSearch prop is passed', () => {
    expect(DASHBOARD).not.toContain('showSearch')
  })

  it('builds the palette pages with the one pagesForNav predicate for every role', () => {
    expect(DASHBOARD).toMatch(/import \{ pagesForNav \} from '@\/lib\/cmdk\/pages'/)
    expect(DASHBOARD.match(/pagesForNav\(/g)).toHaveLength(1)
    expect(DASHBOARD).not.toContain('pagesForNonAdmin')
    expect(DASHBOARD).not.toContain('pagesForViewer')
    // Admins narrow by the RBAC snapshot, exactly like the Sidebar's NavViewer.
    expect(DASHBOARD).toContain('canView: (k: string) => canSeeSectionLink(access, k)')
  })

  it('wires entity search: admins full (admin mode), supervisors / SAs own-sites (portal mode), guards none', () => {
    expect(DASHBOARD).toContain("entitySearch: isAdmin || roles.includes('supervisor') || roles.includes('sa')")
    expect(DASHBOARD).toContain("entityMode: isAdmin ? ('admin' as const) : ('portal' as const)")
    // The palette object is spread into the one provider, so entityMode reaches it.
    expect(DASHBOARD).toMatch(/<CmdKProvider[^>]*\{\.\.\.palette\}/)
  })
})

describe('app/dashboard/admin/layout.tsx no longer owns the palette', () => {
  it('has no provider, dialog or pinned read', () => {
    expect(ADMIN).not.toContain('CmdKProvider')
    expect(ADMIN).not.toContain('CmdKDialogLazy')
    expect(ADMIN).not.toContain('getPinnedDetachmentIds')
  })

  it('has no phone trigger strip any more (the top-bar Search covers every breakpoint)', () => {
    expect(ADMIN).not.toContain('CmdKMobileTrigger')
  })
})

describe('sidebar memory providers sit inside the identity-keyed palette provider', () => {
  const at = (s: string) => DASHBOARD.indexOf(s)
  it('mounts NavGroupMemory once, between <CmdKProvider and <SidebarShell, closed before </CmdKProvider>', () => {
    expect(DASHBOARD.match(/<NavGroupMemory\b/g)).toHaveLength(1)
    expect(at('<CmdKProvider')).toBeLessThan(at('<NavGroupMemory'))
    expect(at('<NavGroupMemory')).toBeLessThan(at('<SidebarShell'))
    expect(at('</NavGroupMemory>')).toBeLessThan(at('</CmdKProvider>'))
    expect(at('<CmdKDialogLazy')).toBeLessThan(at('</NavGroupMemory>'))
  })
  it('passes the owner, the visible groups, and persist off while impersonating', () => {
    expect(DASHBOARD).toContain('ownerId={profile?.id ?? \'\'}')
    expect(DASHBOARD).toContain('visibleGroups={visibleGroups}')
    expect(DASHBOARD).toMatch(/persist=\{persistPrefs\}/)
    expect(DASHBOARD).toContain('isImpersonatingStrict()')
  })
  it('mounts FavouritesProvider inside NavGroupMemory with the palette pages and the saved favourites', () => {
    expect(DASHBOARD.match(/<FavouritesProvider\b/g)).toHaveLength(1)
    expect(at('<NavGroupMemory')).toBeLessThan(at('<FavouritesProvider'))
    expect(at('</FavouritesProvider>')).toBeLessThan(at('</NavGroupMemory>'))
    expect(DASHBOARD).toContain('initial={prefs.pinnedPages}')
    expect(DASHBOARD).toContain('pages={palette.pages}')
  })
})
