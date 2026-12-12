import { describe, it, expect, vi, beforeEach } from 'vitest'
import sharp from 'sharp'

const requireSettingsEditAction = vi.hoisted(() => vi.fn())
const logAuditEvent = vi.hoisted(() => vi.fn())
const revalidatePath = vi.hoisted(() => vi.fn())
const settingsUpsert = vi.hoisted(() => vi.fn())
const settingsFrom = vi.hoisted(() => vi.fn())
const storageUpload = vi.hoisted(() => vi.fn())
const storageRemove = vi.hoisted(() => vi.fn())
const storageFrom = vi.hoisted(() => vi.fn())
const createClient = vi.hoisted(() => vi.fn())
const createAdminClient = vi.hoisted(() => vi.fn())
const rateGate = vi.hoisted(() => vi.fn())

vi.mock('next/cache', () => ({ revalidatePath }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSettingsEditAction }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent,
  AUDIT_ACTIONS: { settings: { updated: 'settings.updated' } },
}))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient }))
// The limiter itself is mocked (it needs the DB); the wording a user sees is the real registry's.
vi.mock('@/lib/rate-limit/wrap', async () => {
  const { USER_MESSAGES } = await vi.importActual<typeof import('@/lib/rate-limit/limits')>('@/lib/rate-limit/limits')
  return {
    gate: rateGate,
    rateLimitError: (_r: unknown, name: keyof typeof USER_MESSAGES) => ({ error: 'rate_limit_exceeded', message: USER_MESSAGES[name] }),
  }
})

import { uploadSignature, removeSignature } from '../signature-actions'

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const JPEG = [0xff, 0xd8, 0xff, 0xe0]
// "RIFF" + 4 size bytes + "WEBP"
const WEBP = [0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]

function makeFile(head: number[], type: string, padTo = 64): File {
  const bytes = new Uint8Array(Math.max(padTo, head.length))
  bytes.set(head)
  return new File([bytes], 'scan', { type })
}

// REAL sharp, no fake: the action decodes the body, so a success-path fixture must be a real
// image (header + zero padding is exactly the bug the decode step exists to refuse).
type RealFormat = 'png' | 'jpeg' | 'webp'
const REAL_MIME = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' } as const

async function realImage(format: RealFormat, width = 200, height = 100): Promise<Uint8Array> {
  // Noisy pixels so the encoded body is incompressible enough that cutting it in half cuts real data.
  const raw = Buffer.alloc(width * height * 3)
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 7 + (i >> 3)) & 255
  const out = await sharp(raw, { raw: { width, height, channels: 3 } })[format]().toBuffer()
  return new Uint8Array(out)
}

async function realFile(format: RealFormat, padTo = 0): Promise<File> {
  const img = await realImage(format)
  const bytes = new Uint8Array(Math.max(padTo, img.length))
  bytes.set(img) // anything after the image data is trailing padding the decoder ignores
  return new File([bytes], 'scan', { type: REAL_MIME[format] })
}

function uploadForm(slot: string | null, file: File | string | null): FormData {
  const fd = new FormData()
  if (slot !== null) fd.set('slot', slot)
  if (file !== null) fd.set('file', file)
  return fd
}

const UUID_PATH = (slot: string, ext: string) =>
  new RegExp(`^${slot}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.${ext}$`)

const LIMIT_MESSAGE = "You've changed a lot of signatures in the last hour. Please wait a moment before continuing."

function expectNothingTouched() {
  expect(storageUpload).not.toHaveBeenCalled()
  expect(storageRemove).not.toHaveBeenCalled()
  expect(settingsUpsert).not.toHaveBeenCalled()
  expect(logAuditEvent).not.toHaveBeenCalled()
  expect(revalidatePath).not.toHaveBeenCalled()
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  requireSettingsEditAction.mockResolvedValue({ ok: true, access: { userId: 'admin-1' } })
  rateGate.mockResolvedValue({ allowed: true })
  settingsUpsert.mockResolvedValue({ error: null })
  settingsFrom.mockReturnValue({ upsert: settingsUpsert })
  createClient.mockResolvedValue({ from: settingsFrom })
  storageUpload.mockResolvedValue({ data: { path: 'x' }, error: null })
  storageRemove.mockResolvedValue({ data: [], error: null })
  storageFrom.mockReturnValue({ upload: storageUpload, remove: storageRemove })
  createAdminClient.mockReturnValue({ storage: { from: storageFrom } })
})

describe('uploadSignature', () => {
  it('refuses a non-editor before any storage or settings call', async () => {
    requireSettingsEditAction.mockResolvedValue({ ok: false, error: 'Only Super Admins and Department Managers can edit app settings.' })
    const res = await uploadSignature(uploadForm('ddo-president', makeFile(PNG, 'image/png')))
    expect(res).toEqual({ error: 'Only Super Admins and Department Managers can edit app settings.' })
    expect(rateGate).not.toHaveBeenCalled()
    expect(createAdminClient).not.toHaveBeenCalled()
    expect(createClient).not.toHaveBeenCalled()
    expectNothingTouched()
  })

  it.each([
    ['an unknown slot', 'ddo-janitor'],
    ['a path-like slot', '../legacy'],
    ['a blank slot', ''],
    ['a missing slot', null],
  ])('refuses %s', async (_label, slot) => {
    const res = await uploadSignature(uploadForm(slot, makeFile(PNG, 'image/png')))
    expect(res).toEqual({ error: 'Unknown signature slot.' })
    expectNothingTouched()
  })

  it.each([
    ['no file', null],
    ['a text field instead of a file', 'not a file'],
    ['an empty file', new File([], 'empty.png', { type: 'image/png' })],
  ])('refuses %s', async (_label, file) => {
    const res = await uploadSignature(uploadForm('ao-approver', file))
    expect(res).toEqual({ error: 'Choose a signature image to upload.' })
    expectNothingTouched()
  })

  it.each([
    ['image/gif', PNG],
    ['application/pdf', PNG],
    ['image/svg+xml', PNG],
    ['', PNG],
  ])('refuses the MIME type %j', async (type, head) => {
    const res = await uploadSignature(uploadForm('ao-approver', makeFile(head, type)))
    expect(res).toEqual({ error: 'The signature must be a PNG, JPEG or WebP image.' })
    expectNothingTouched()
  })

  it('refuses a file over 2 MB', async () => {
    const res = await uploadSignature(uploadForm('ao-approver', makeFile(PNG, 'image/png', 2 * 1024 * 1024 + 1)))
    expect(res).toEqual({ error: 'The signature image must be 2 MB or smaller.' })
    expectNothingTouched()
  })

  it('accepts a file of exactly 2 MB', async () => {
    const res = await uploadSignature(uploadForm('ao-approver', await realFile('png', 2 * 1024 * 1024)))
    expect(res).toEqual({ success: true })
    expect(storageUpload).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a JPEG body declared as PNG', JPEG, 'image/png'],
    ['a PNG body declared as JPEG', PNG, 'image/jpeg'],
    ['a PNG body declared as WebP', PNG, 'image/webp'],
    ['a RIFF body that is not WebP, declared as WebP', [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45], 'image/webp'],
    ['a script declared as PNG', Array.from(new TextEncoder().encode('<svg onload=alert(1)>')), 'image/png'],
    ['a truncated PNG signature', PNG.slice(0, 4), 'image/png'],
  ])('refuses %s (magic bytes disagree)', async (_label, head, type) => {
    const res = await uploadSignature(uploadForm('ao-approver', makeFile(head, type, head.length)))
    expect(res).toEqual({ error: 'That file is not a valid PNG, JPEG or WebP image.' })
    expectNothingTouched()
  })

  describe('rate limit', () => {
    it("charges the signed-in admin's signature_write bucket once per upload", async () => {
      await uploadSignature(uploadForm('ao-approver', await realFile('png')))
      expect(rateGate).toHaveBeenCalledTimes(1)
      expect(rateGate).toHaveBeenCalledWith('signature_write', 'user:admin-1', expect.objectContaining({ userId: 'admin-1' }))
    })

    it('returns the limit message without touching storage, app_settings, the audit log or the cache', async () => {
      rateGate.mockResolvedValue({ allowed: false, retryAfter: 120 })
      const res = await uploadSignature(uploadForm('ao-approver', await realFile('png')))
      expect(res).toEqual({ error: LIMIT_MESSAGE })
      expect(createAdminClient).not.toHaveBeenCalled()
      expect(createClient).not.toHaveBeenCalled()
      expectNothingTouched()
    })
  })

  describe('a body that is not a decodable image', () => {
    const NOT_VALID = { error: 'That file is not a valid PNG, JPEG or WebP image.' }

    it('refuses a valid PNG signature followed only by zero padding', async () => {
      const res = await uploadSignature(uploadForm('ao-approver', makeFile(PNG, 'image/png')))
      expect(res).toEqual(NOT_VALID)
      expectNothingTouched()
      expect(createAdminClient).not.toHaveBeenCalled()
      expect(createClient).not.toHaveBeenCalled()
    })

    it.each(['png', 'jpeg', 'webp'] as const)('refuses a real %s cut in half', async (format) => {
      const whole = await realImage(format)
      const truncated = new File([whole.slice(0, Math.floor(whole.length / 2))], 'scan', { type: REAL_MIME[format] })
      const res = await uploadSignature(uploadForm('ddo-president', truncated))
      expect(res).toEqual(NOT_VALID)
      expectNothingTouched()
      expect(createAdminClient).not.toHaveBeenCalled()
      expect(createClient).not.toHaveBeenCalled()
    })

    it.each([
      ['wider', 10_001, 1],
      ['taller', 1, 10_001],
    ])('refuses an image that is absurdly %s', async (_label, width, height) => {
      const body = await sharp({ create: { width, height, channels: 3, background: '#000000' } }).png().toBuffer()
      const res = await uploadSignature(uploadForm('ao-approver', new File([new Uint8Array(body)], 'scan', { type: 'image/png' })))
      expect(res).toEqual(NOT_VALID)
      expectNothingTouched()
    })

    it('still accepts a tiny 1x1 image', async () => {
      const body = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#000000' } }).png().toBuffer()
      const res = await uploadSignature(uploadForm('ao-approver', new File([new Uint8Array(body)], 'scan', { type: 'image/png' })))
      expect(res).toEqual({ success: true })
    })
  })

  it.each(['png', 'jpeg', 'webp'] as const)('accepts a valid small %s and stores exactly its bytes', async (format) => {
    const file = await realFile(format)
    const res = await uploadSignature(uploadForm('ao-approver', file))
    expect(res).toEqual({ success: true })
    expect(storageUpload).toHaveBeenCalledTimes(1)
    expect(storageUpload.mock.calls[0][1]).toEqual(new Uint8Array(await file.arrayBuffer()))
    expect(settingsUpsert).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['ddo-president', 'ddo_president_signature_url'],
    ['ddo-ops-manager', 'ddo_ops_manager_signature_url'],
    ['ddo-custodian', 'ddo_custodian_signature_url'],
    ['ddo-admin-officer', 'ddo_admin_officer_signature_url'],
    ['ao-approver', 'assignment_order_approver_signature_url'],
    ['ao-preparer', 'assignment_order_preparer_signature_url'],
  ])('uploads %s to <slot>/<uuid>.png and points %s at it', async (slot, key) => {
    const res = await uploadSignature(uploadForm(slot, await realFile('png')))
    expect(res).toEqual({ success: true })

    expect(storageFrom).toHaveBeenCalledWith('signatures')
    expect(storageUpload).toHaveBeenCalledTimes(1)
    const [path, body, opts] = storageUpload.mock.calls[0]
    expect(path).toMatch(UUID_PATH(slot, 'png'))
    expect(body).toBeInstanceOf(Uint8Array)
    expect(opts).toEqual({ contentType: 'image/png', upsert: false })

    expect(settingsFrom).toHaveBeenCalledWith('app_settings')
    expect(settingsUpsert).toHaveBeenCalledTimes(1)
    const [row, conflict] = settingsUpsert.mock.calls[0]
    expect(row).toMatchObject({ key, value: `sig:${path}` })
    expect(conflict).toEqual({ onConflict: 'key' })

    expect(logAuditEvent).toHaveBeenCalledTimes(1)
    expect(logAuditEvent).toHaveBeenCalledWith({
      action: 'settings.updated',
      resourceType: 'app_settings',
      metadata: { changedKeys: [key] },
    })
    expect(revalidatePath).toHaveBeenCalledWith('/dashboard/admin/settings')
  })

  it.each([
    ['image/jpeg', 'jpeg', 'jpg'],
    ['image/webp', 'webp', 'webp'],
  ] as const)('keeps %s uploads as .%s with the sniffed content type', async (type, format, ext) => {
    const res = await uploadSignature(uploadForm('ddo-custodian', await realFile(format)))
    expect(res).toEqual({ success: true })
    const [path, , opts] = storageUpload.mock.calls[0]
    expect(path).toMatch(UUID_PATH('ddo-custodian', ext))
    expect(opts).toEqual({ contentType: type, upsert: false })
  })

  it('gives every upload a fresh key and never deletes the previous object', async () => {
    await uploadSignature(uploadForm('ao-preparer', await realFile('png')))
    await uploadSignature(uploadForm('ao-preparer', await realFile('png')))
    const [first, second] = storageUpload.mock.calls.map((c) => c[0])
    expect(first).not.toBe(second)
    expect(storageRemove).not.toHaveBeenCalled()
  })

  it('a failed storage upload is an error, writes no setting and is not audited', async () => {
    storageUpload.mockResolvedValue({ data: null, error: new Error('bucket unreachable') })
    const res = await uploadSignature(uploadForm('ao-approver', await realFile('png')))
    expect(res).toEqual({ error: 'Could not upload the signature. Try again.' })
    expect(settingsUpsert).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('a failed setting write removes only the object it just uploaded and is not audited', async () => {
    settingsUpsert.mockResolvedValue({ error: new Error('db down') })
    const res = await uploadSignature(uploadForm('ao-approver', await realFile('png')))
    expect(res).toEqual({ error: 'Could not save the signature. Try again.' })
    const uploaded = storageUpload.mock.calls[0][0]
    expect(storageRemove).toHaveBeenCalledTimes(1)
    expect(storageRemove).toHaveBeenCalledWith([uploaded])
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

describe('removeSignature', () => {
  const removeForm = (slot: string | null) => {
    const fd = new FormData()
    if (slot !== null) fd.set('slot', slot)
    return fd
  }

  it('refuses a non-editor before any storage or settings call', async () => {
    requireSettingsEditAction.mockResolvedValue({ ok: false, error: 'Only Super Admins and Department Managers can edit app settings.' })
    expect(await removeSignature(removeForm('ddo-president'))).toEqual({
      error: 'Only Super Admins and Department Managers can edit app settings.',
    })
    expect(rateGate).not.toHaveBeenCalled()
    expect(createClient).not.toHaveBeenCalled()
    expectNothingTouched()
  })

  it.each([['ddo-janitor'], ['../legacy'], [''], [null]])('refuses the slot %j', async (slot) => {
    expect(await removeSignature(removeForm(slot))).toEqual({ error: 'Unknown signature slot.' })
    expectNothingTouched()
  })

  it('blanks the slot’s setting, audits the key, and leaves the stored object alone', async () => {
    expect(await removeSignature(removeForm('ddo-ops-manager'))).toEqual({ success: true })
    expect(settingsUpsert).toHaveBeenCalledTimes(1)
    const [row, conflict] = settingsUpsert.mock.calls[0]
    expect(row).toMatchObject({ key: 'ddo_ops_manager_signature_url', value: '' })
    expect(conflict).toEqual({ onConflict: 'key' })
    expect(logAuditEvent).toHaveBeenCalledWith({
      action: 'settings.updated',
      resourceType: 'app_settings',
      metadata: { changedKeys: ['ddo_ops_manager_signature_url'] },
    })
    expect(revalidatePath).toHaveBeenCalledWith('/dashboard/admin/settings')
    expect(createAdminClient).not.toHaveBeenCalled()
    expect(storageRemove).not.toHaveBeenCalled()
  })

  it("charges the signed-in admin's signature_write bucket once per removal", async () => {
    await removeSignature(removeForm('ao-approver'))
    expect(rateGate).toHaveBeenCalledTimes(1)
    expect(rateGate).toHaveBeenCalledWith('signature_write', 'user:admin-1', expect.objectContaining({ userId: 'admin-1' }))
  })

  it('a rate-limited removal returns the limit message and leaves the setting alone', async () => {
    rateGate.mockResolvedValue({ allowed: false, retryAfter: 120 })
    expect(await removeSignature(removeForm('ao-approver'))).toEqual({ error: LIMIT_MESSAGE })
    expect(createClient).not.toHaveBeenCalled()
    expect(createAdminClient).not.toHaveBeenCalled()
    expectNothingTouched()
  })

  it('a failed write is an error and is not audited', async () => {
    settingsUpsert.mockResolvedValue({ error: new Error('db down') })
    expect(await removeSignature(removeForm('ao-approver'))).toEqual({ error: 'Could not remove the signature. Try again.' })
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})
