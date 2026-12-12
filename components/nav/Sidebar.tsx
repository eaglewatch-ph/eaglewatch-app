import { Fragment } from 'react'
import Image from 'next/image'
import NavItem from './NavItem'
import NavGroup from './NavGroup'
import AccountMenu from './AccountMenu'
import FoldAllButton from './FoldAllButton'
import FavouritesBlock from './FavouritesBlock'
import { navIcon } from './nav-icons'
import { activeRoles, getMyProfile } from '@/lib/auth'
import { isAdminRole } from '@/lib/roles'
import { displayRoles } from '@/lib/nav/account-roles'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { buildNavViewer } from '@/lib/nav/build-viewer'
import { getActiveImpersonationCached } from '@/lib/impersonation/active'
import { stopImpersonation } from '@/app/dashboard/admin/settings/impersonation-actions'
import { isArrivalSoundoffGloballyEnabled } from '@/lib/deployment-soundoff/enabled'
import { isGuardGuideEnabled } from '@/lib/guard-guide/enabled'
import { NAV_SECTIONS, isGroup, type NavLink, type NavGroupDef, type NavSection } from '@/lib/nav/admin-nav'
import { isLinkVisible, isGroupVisible, isSectionVisible, groupPaths, groupExcludePaths, linkExcludePrefixes, linkTarget, type NavViewer } from '@/lib/nav/visibility'
import type { Profile } from '@/types/auth'

function renderLink(link: NavLink, v: NavViewer, groupLabel?: string) {
  if (!isLinkVisible(link, v)) return null
  const target = linkTarget(link, v)
  return (
    <NavItem
      key={link.href}
      href={link.href}
      target={target === link.href ? undefined : target}
      label={link.label}
      icon={navIcon(link.icon)}
      matchPrefixes={link.matchPrefixes}
      excludePrefixes={linkExcludePrefixes(link, groupLabel, v)}
      exactMatch={link.exactMatch}
      badgeSource={link.badgeSource}
      badgeNoun={link.badgeNoun}
      badgeCappedSource={link.badgeCappedSource}
      badgeTone={link.badgeTone}
      liveBadgeSource={link.liveBadgeSource}
    />
  )
}

/** Visible when at least one gate path is in a section the viewer can view
 *  (or the group is ungated). Arrival paths drop out with the kill-switch. */
function renderGroup(group: NavGroupDef, v: NavViewer) {
  if (!isGroupVisible(group, v)) return null
  return (
    <NavGroup key={group.label} label={group.label} dotColor={group.dotColor} paths={groupPaths(group, v)} excludePaths={groupExcludePaths(group, v)}>
      {group.items.map((item) => renderLink(item, v, group.label))}
    </NavGroup>
  )
}

function renderSection(section: NavSection, index: number, v: NavViewer) {
  if (!isSectionVisible(section, v)) return null
  return (
    <Fragment key={section.heading ?? index}>
      {section.heading && (
        <div className="pt-4 pb-1 px-3">
          <p className="text-xs font-semibold text-gray-400 uppercase tracking-wider">{section.heading}</p>
        </div>
      )}
      {section.entries.map((e) => (isGroup(e) ? renderGroup(e, v) : renderLink(e, v)))}
    </Fragment>
  )
}

export default async function Sidebar() {
  // The profile is the only thing the nav STRUCTURE needs, and the dashboard
  // layout's getCurrentUserRoles() has almost always resolved it already
  // through getMyProfile()'s per-request cache — so for a non-admin this
  // renders with no blocking round trip at all.
  //
  // Badge counts (five serial stages, worth avoiding on this component's own
  // critical path) are no longer loaded here at all — the dashboard layout
  // creates ONE `badgesPromise` (same arguments this used to compute) and
  // hands it down through the shared nav badge context provider, wrapping
  // both this sidebar and the page content, so a page-level tab strip can
  // also read badge counts.
  const profile = await getMyProfile()
  if (!profile) return null

  const roles = activeRoles(profile) as Profile['roles']
  const isAdmin = isAdminRole(roles)

  // The RBAC matrix gates admin nav only: the gating lives in lib/nav/visibility.ts (isLinkVisible /
  // isGroupVisible). canSeeSectionLink() is canViewSection plus the admin + `sa`-role reports-sa
  // exception, and is false for a non-admin because access is null here. Role-gated groups
  // (Guard / Supervisor / Security Assistant) admit a non-admin by role, never by this matrix — so
  // for a guard / SA / supervisor this read could never change what renders. It was the entire
  // blocking wire cost of their sidebar.
  //
  // Gated HERE rather than inside getAdminAccess() on purpose: making the
  // matrix read conditional in access.ts would turn one parallel wave into two
  // serial ones for a classified admin calling it cold from a server action.
  // At this call site an admin pays nothing — getAdminAccess() finds
  // getMyProfile() already cached, so it is still exactly one round trip.
  //
  // The active-impersonation read runs alongside it so an admin pays no extra
  // serial wait; it returns early (one cookies() lookup) unless a backup
  // cookie exists.
  const [access, active] = await Promise.all([
    isAdmin ? getAdminAccess() : Promise.resolve(null),
    getActiveImpersonationCached(),
  ])

  // isSuperAdmin is read off the roles (buildNavViewer), not the access snapshot: it is the
  // exact same value and must not drag the RBAC matrix onto a guard's critical path.
  const viewer = buildNavViewer({ roles, access, arrivalEnabled: isArrivalSoundoffGloballyEnabled(), guideEnabled: isGuardGuideEnabled() })

  // h-dvh, not h-screen (here and on SidebarShell's drawer): phones size 100vh
  // as if their toolbar were hidden, so the last links — the Security
  // Assistant group — sat behind it and scrolling to them snapped back.
  // The nav's scroll is contained (no chaining to the page) and its bottom
  // padding clears the iPhone home indicator (the viewport is `cover`).
  return (
    <aside className="w-60 h-dvh bg-white border-r border-gray-200 flex flex-col flex-shrink-0">
      {/* `pr-14` below md keeps the header clear of the 44px drawer-close
          button (SidebarShell renders it absolutely at top-3/right-3). No close
          button exists from md up, so the padding reverts there. */}
      <div className="px-4 py-5 pr-14 md:pr-4 border-b border-gray-100">
        <div className="flex items-center gap-3">
          <Image src="/logo.png" alt="Eaglewatch" width={40} height={40}
            style={{ width: 40, height: 40 }}
            className="flex-shrink-0" />
          <h1 className="text-base font-bold text-gray-900 leading-tight">Eaglewatch</h1>
          <FoldAllButton />
        </div>
        <div className="mt-3">
          {/* Settings, Keyboard shortcuts and Sign out live in here now (they
              used to be a permanent footer strip). */}
          <AccountMenu
            userId={profile.id}
            name={profile.full_name ?? profile.email ?? 'Account'}
            email={profile.email ?? null}
            roles={displayRoles(roles)}
            impersonation={active ? { targetName: active.targetName, stop: stopImpersonation } : null}
          />
        </div>
      </div>

      <nav className="flex-1 px-2 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))] space-y-0.5 overflow-y-auto overscroll-contain">
        <FavouritesBlock />
        {NAV_SECTIONS.map((section, i) => renderSection(section, i, viewer))}
      </nav>
    </aside>
  )
}
