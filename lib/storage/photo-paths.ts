// lib/storage/photo-paths.ts
// Pure: turn a mix of stored photo references (scalars or arrays, any form parseMediaRef reads) into the de-duplicated set of object
// names within the `photos` bucket, for supabase.storage.from('photos').remove(paths). For undoing an upload the caller has just made:
// a removal of anything already saved goes through the storage retirement claim instead (lib/storage/retire-orphans.ts).

import { parseMediaRef } from '@/lib/storage/media-ref'

export const PHOTOS_BUCKET = 'photos'

export function extractPhotoPaths(
  inputs: Array<string | null | undefined | Array<string | null | undefined>>,
): string[] {
  const out = new Set<string>()
  for (const value of inputs.flat()) {
    const ref = parseMediaRef(value)
    if (ref?.bucket === PHOTOS_BUCKET) out.add(ref.key)
  }
  return Array.from(out)
}
