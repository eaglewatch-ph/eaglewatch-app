// lib/storage/media-access.ts
// Who may open a stored photo or video through the app. Pure.
import { isAdminRole } from '@/lib/roles'
import { mediaOwnerId, type MediaBucket } from './media-ref'

/** Staff open every photo: the admin tier, supervisors and SAs. `roles` are the ACTIVE roles (activeRoles / activeRolesOf). */
export function isMediaStaff(roles: readonly string[]): boolean {
  return isAdminRole(roles) || roles.includes('supervisor') || roles.includes('sa')
}

/**
 * Staff open everything; anyone else only an object whose name carries their own user id (an unlisted folder has no owner).
 * The caller refuses a signed-out or non-active account first.
 */
export function canOpenMedia({ roles, userId, bucket, key }: {
  roles: readonly string[]
  userId: string
  bucket: MediaBucket
  key: string
}): boolean {
  return isMediaStaff(roles) || mediaOwnerId(bucket, key) === userId
}
