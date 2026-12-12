'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireSettingsEditAction } from '@/lib/admin-rbac/require'
import { flattenToJpegDataUrl } from '@/lib/ddo/pdf/images'
import { SIGNATURE_MAX_FIT } from '@/lib/signatures/resolve'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import {
  SIGNATURE_BUCKET,
  SIGNATURE_SLOT_SETTING_KEYS,
  isSafeSignaturePath,
  isSignatureSlot,
  toSignatureRef,
} from '@/lib/signatures/slots'
import {
  SIGNATURE_TYPE_EXTENSIONS,
  SIGNATURE_UPLOAD_MAX_BYTES,
  isSignatureUploadType,
  sniffSignatureImageType,
} from '@/lib/signatures/upload'

// Officer signature images (DDO + Assignment Order). The images live in the PRIVATE
// `signatures` bucket, which has no storage policies — only the service-role client
// below can write or read it — and App Settings stores a `sig:<object path>` ref. These
// two actions are the ONLY way a signature enters or leaves a setting (saveSettings no
// longer carries the *_signature_url keys). Both take the same gate as saveSettings.
//
// An upload always gets a fresh key and NOTHING is ever deleted from the bucket: a
// frozen DDO snapshot may still point at the previous object, and it must keep printing.

const SETTINGS_PATH = '/dashboard/admin/settings'

type SignatureResult = { error?: string; success?: boolean }

const NOT_AN_IMAGE_ERROR = 'That file is not a valid PNG, JPEG or WebP image.'
/** Widest / tallest signature we accept; a 2 MB file can still claim a huge canvas. */
const SIGNATURE_MAX_DIMENSION = 10_000

// The magic bytes only prove the header: a truncated or garbage body behind a valid header
// would be stored, replace the slot's ref, and then fail to decode in the resolver, so the
// signature would silently stop printing. Decode it here, through the same flatten the
// resolver uses, so what is accepted is exactly what can be printed. Server-only (sharp).
async function decodesAsSignatureImage(bytes: Uint8Array): Promise<boolean> {
  try {
    const input = Buffer.from(bytes)
    const sharp = (await import('sharp')).default
    const { width, height } = await sharp(input, { failOn: 'error' }).metadata()
    if (!width || !height || width > SIGNATURE_MAX_DIMENSION || height > SIGNATURE_MAX_DIMENSION) return false
    await flattenToJpegDataUrl(input, { fitWithin: SIGNATURE_MAX_FIT })
    return true
  } catch {
    return false
  }
}

export async function uploadSignature(formData: FormData): Promise<SignatureResult> {
  const auth = await requireSettingsEditAction()
  if (!auth.ok) return { error: auth.error }
  const limit = await gate('signature_write', `user:${auth.access.userId}`, {
    userId: auth.access.userId,
    resourceType: 'app_settings',
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'signature_write').message }

  const slot = formData.get('slot')
  if (!isSignatureSlot(slot)) return { error: 'Unknown signature slot.' }

  const file = formData.get('file')
  if (!file || typeof file === 'string' || typeof file.arrayBuffer !== 'function' || file.size === 0) {
    return { error: 'Choose a signature image to upload.' }
  }
  if (!isSignatureUploadType(file.type)) return { error: 'The signature must be a PNG, JPEG or WebP image.' }
  if (file.size > SIGNATURE_UPLOAD_MAX_BYTES) return { error: 'The signature image must be 2 MB or smaller.' }

  // The browser-supplied type is only a claim: the leading bytes must agree with it.
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (bytes.length > SIGNATURE_UPLOAD_MAX_BYTES) return { error: 'The signature image must be 2 MB or smaller.' }
  if (sniffSignatureImageType(bytes) !== file.type) return { error: NOT_AN_IMAGE_ERROR }
  // Nothing below this line (storage, app_settings) runs for an image that cannot be decoded.
  if (!(await decodesAsSignatureImage(bytes))) return { error: NOT_AN_IMAGE_ERROR }

  const objectPath = `${slot}/${crypto.randomUUID()}.${SIGNATURE_TYPE_EXTENSIONS[file.type]}`
  if (!isSafeSignaturePath(objectPath)) return { error: 'Could not upload the signature. Try again.' }

  const { error: uploadError } = await createAdminClient()
    .storage.from(SIGNATURE_BUCKET)
    .upload(objectPath, bytes, { contentType: file.type, upsert: false })
  if (uploadError) {
    console.error('[signatures] upload failed', { label: slot, error: uploadError })
    return { error: 'Could not upload the signature. Try again.' }
  }

  const key = SIGNATURE_SLOT_SETTING_KEYS[slot]
  const { error: saveError } = await (await createClient())
    .from('app_settings')
    .upsert({ key, value: toSignatureRef(objectPath), updated_at: new Date().toISOString() }, { onConflict: 'key' })
  if (saveError) {
    console.error('[signatures] could not save the signature setting', { label: slot, error: saveError })
    // The new object is not referenced by anything yet, so dropping it is safe (unlike
    // the previous one, which is never touched). Best effort: a leftover is only clutter.
    await createAdminClient().storage.from(SIGNATURE_BUCKET).remove([objectPath])
    return { error: 'Could not save the signature. Try again.' }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.settings.updated,
    resourceType: 'app_settings',
    metadata: { changedKeys: [key] },
  })
  revalidatePath(SETTINGS_PATH)
  return { success: true }
}

export async function removeSignature(formData: FormData): Promise<SignatureResult> {
  const auth = await requireSettingsEditAction()
  if (!auth.ok) return { error: auth.error }
  const limit = await gate('signature_write', `user:${auth.access.userId}`, {
    userId: auth.access.userId,
    resourceType: 'app_settings',
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'signature_write').message }

  const slot = formData.get('slot')
  if (!isSignatureSlot(slot)) return { error: 'Unknown signature slot.' }

  // Blanking the setting is the whole removal: the bucket object stays, because a frozen
  // DDO snapshot may still reference it.
  const key = SIGNATURE_SLOT_SETTING_KEYS[slot]
  const { error } = await (await createClient())
    .from('app_settings')
    .upsert({ key, value: '', updated_at: new Date().toISOString() }, { onConflict: 'key' })
  if (error) {
    console.error('[signatures] could not clear the signature setting', { label: slot, error })
    return { error: 'Could not remove the signature. Try again.' }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.settings.updated,
    resourceType: 'app_settings',
    metadata: { changedKeys: [key] },
  })
  revalidatePath(SETTINGS_PATH)
  return { success: true }
}
