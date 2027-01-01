// Who may see and who may make promotion orders. An order shows what Clients and HR show, so seeing one needs an active admin
// with view of either; making, cancelling or signing also needs edit of Materials.
import { redirect } from 'next/navigation'
import { getAdminAccess, type AdminAccess } from '@/lib/admin-rbac/access'
import { passesSectionView, requireSectionEdit, type SectionGateDeny } from '@/lib/admin-rbac/require'

/** Pure: may this viewer see orders, their files and their history? Only the admin tier: the section view of a non-admin says nothing here. */
export function canViewPromotionOrders(access: AdminAccess | null): boolean {
  if (!access || !access.isAdmin) return false
  return passesSectionView(access, 'clients') || passesSectionView(access, 'human-resources')
}

/** Pages and route handlers. Denies as requireAdminSection does: to /dashboard. */
export async function requirePromotionOrderView(): Promise<AdminAccess> {
  const access = await getAdminAccess()
  if (!canViewPromotionOrders(access)) redirect('/dashboard')
  return access as AdminAccess
}

/** Server actions. `actorId` is the signed-in account; a refusal has the shape requireSectionEdit gives. */
export async function requirePromotionOrderEdit(): Promise<{ ok: true; actorId: string } | SectionGateDeny> {
  const gate = await requireSectionEdit('materials')
  if (!gate.ok) return gate
  if (!canViewPromotionOrders(gate.access)) return { ok: false, error: 'Your classification does not have access to this section' }
  return { ok: true, actorId: gate.access.userId }
}
