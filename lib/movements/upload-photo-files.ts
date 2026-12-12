import { safeExtension } from '@/lib/storage/safe-extension'
import { MOVEMENT_DOCUMENTS_BUCKET, privateRef } from '@/lib/movements/attachment-ref'

// Legacy server-side multipart fallback for the free-form photos (the forms normally upload browser-direct): same private bucket and layout,
// slot 'photo' (MovementPanel's EagerUploader folder is guard-movements/photo too). Returns the stored references of the files that uploaded.
export async function uploadPhotoFiles(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  userId: string,
  files: File[],
): Promise<string[]> {
  const refs: string[] = []
  for (const file of files) {
    if (!file || file.size === 0) continue
    const ext = safeExtension(file, 'jpg')
    const path = `guard-movements/photo/${userId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`
    const { error } = await supabase.storage.from(MOVEMENT_DOCUMENTS_BUCKET).upload(path, file, { contentType: file.type })
    if (error) continue
    refs.push(privateRef(path))
  }
  return refs
}
