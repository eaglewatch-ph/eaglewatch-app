import { describe, it, expect, vi } from 'vitest'
import { uploadAttachment } from '../payload'
import { uploadPhotoFiles } from '../upload-photo-files'
import { parseAttachmentRef } from '../attachment-ref'

// The server-side upload fallbacks (a form that still ships raw Files) write to the PRIVATE bucket in the layout the bucket's INSERT policy
// admits - guard-movements/<slot>/<uid>/<file>, exactly 3 folders - and return the stored reference, never a public URL.
function fakeSupabase(uploadError: unknown = null) {
  const upload = vi.fn(async () => ({ error: uploadError }))
  const getPublicUrl = vi.fn(() => ({ data: { publicUrl: 'https://x/storage/v1/object/public/photos/should-not-be-used' } }))
  const from = vi.fn(() => ({ upload, getPublicUrl }))
  return { client: { storage: { from } }, from, upload, getPublicUrl }
}
const png = (name = 'a.png') => new File([new Uint8Array([1, 2, 3])], name, { type: 'image/png' })

describe('uploadAttachment (typed-column fallback)', () => {
  it('uploads to movement-documents under guard-movements/<slot>/<uid>/ and returns the private reference', async () => {
    const f = fakeSupabase()
    const ref = await uploadAttachment(f.client, 'u-1', png(), 'vl_proof_ticket')
    expect(f.from).toHaveBeenCalledWith('movement-documents')
    expect(f.from).not.toHaveBeenCalledWith('photos')
    const path = (f.upload.mock.calls[0] as unknown[])[0] as string
    expect(path).toMatch(/^guard-movements\/vl_proof_ticket\/u-1\/\d+-[a-z0-9]+\.png$/)
    expect(path.split('/').length - 1).toBe(3) // 3 folders (foldername depth) + the file name
    expect(ref).toBe(`movement-documents/${path}`)
    expect(parseAttachmentRef(ref)).toEqual({ kind: 'private', key: path })
    expect(f.getPublicUrl).not.toHaveBeenCalled()
  })

  it('null for an empty file or a failed upload (nothing stored)', async () => {
    expect(await uploadAttachment(fakeSupabase().client, 'u-1', new File([], 'e.png'), 'tl_attachment')).toBeNull()
    expect(await uploadAttachment(fakeSupabase({ message: 'denied' }).client, 'u-1', png(), 'tl_attachment')).toBeNull()
  })
})

describe('uploadPhotoFiles (free-form photos fallback)', () => {
  it('uploads each file to movement-documents under guard-movements/photo/<uid>/ and returns references, skipping empty and failed files', async () => {
    const f = fakeSupabase()
    const refs = await uploadPhotoFiles(f.client, 'u-2', [png('one.png'), new File([], 'empty.png'), png('two.png')])
    expect(refs).toHaveLength(2)
    expect(f.upload).toHaveBeenCalledTimes(2)
    for (const r of refs) {
      expect(r).toMatch(/^movement-documents\/guard-movements\/photo\/u-2\/\d+-[a-z0-9]+\.png$/)
      expect(parseAttachmentRef(r)?.kind).toBe('private')
    }
    expect(f.from).toHaveBeenCalledWith('movement-documents')
    expect(f.from).not.toHaveBeenCalledWith('photos')
    expect(f.getPublicUrl).not.toHaveBeenCalled()
    expect(await uploadPhotoFiles(fakeSupabase({ message: 'denied' }).client, 'u-2', [png()])).toEqual([])
  })
})
