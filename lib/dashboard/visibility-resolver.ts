// lib/dashboard/visibility-resolver.ts
// Pure visibility resolver for dashboard cards + sections.
//
// Rules:
// - super_admin sees everything.
// - A card/section with empty classifications is visible to all admins.
// - Otherwise, the profile's admin_classifications must intersect the
//   card/section classifications.

import type { CardDef, SectionDef } from './types'

type ResolverProfile = {
  admin_classifications: string[]
  roles: string[]
}

function isSuperAdmin(profile: ResolverProfile): boolean {
  return profile.roles.includes('super_admin')
}

export function getVisibleCards(
  cards: readonly CardDef[],
  profile: ResolverProfile,
): CardDef[] {
  if (isSuperAdmin(profile)) return [...cards]
  return cards.filter((card) => {
    if (card.classifications.length === 0) return true
    return card.classifications.some((c) =>
      profile.admin_classifications.includes(c),
    )
  })
}

export function isSectionVisible(
  section: SectionDef,
  profile: ResolverProfile,
): boolean {
  if (isSuperAdmin(profile)) return true
  if (section.classifications.length === 0) return true
  return section.classifications.some((c) =>
    profile.admin_classifications.includes(c),
  )
}
