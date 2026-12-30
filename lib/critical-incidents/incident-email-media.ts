// lib/critical-incidents/incident-email-media.ts
// The files an incident email carries. A sent email holds its own copies (attachments), so it never depends on where they are stored.
import 'server-only'
import { fetchOwnStorageImage } from '@/lib/ddo/pdf/images'
import { isStaging } from '@/lib/staging/flag'
import { admitReportMedia, getHourlySignedUrl } from '@/lib/storage/media-signed'
import type { MediaRef } from '@/lib/storage/media-ref'
import { contentTypeFor, PHOTOS_ALLOWED_MIME, PHOTOS_MAX_BYTES } from '@/lib/storage/photo-bucket-limits'
import { isImageUrl, MAX_INLINE_PHOTOS, type IncidentEmailMedia } from './incident-email-template'

/** Raw bytes all attachments of one email may hold together, the CCTV form included. */
export const CI_EMAIL_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024
/** One limit for reading the whole set of files. */
export const CI_EMAIL_MEDIA_TIMEOUT_MS = 20_000
const FILES_AT_ONCE = 3
const MAX_IMAGE_SIDE = 1280
/** Larger than any phone photo we expect; a bigger image is left out rather than decoded. */
const MAX_INPUT_PIXELS = 50_000_000
const SHRINK_TIMEOUT_SECONDS = 10

export type IncidentEmailMediaRow = {
  photo_urls: string[] | null
  video_urls: string[] | null
  cctv_form_url: string | null
  submitted_by: string | null
}

/** An attachment as the provider's HTTP API takes it. */
export type IncidentEmailAttachment = { filename: string; content: string; content_type: string; content_id?: string }

/** The stored files of one incident that may go out with it: right bucket, right folder, uploaded by the submitter or by staff. */
async function incidentFiles(row: IncidentEmailMediaRow, staffLookupDeadline?: number) {
  const rule = { ownerId: row.submitted_by, staffUploaderAllowed: true, staffLookupDeadline }
  const photoValues = (row.photo_urls ?? []).filter(Boolean)
  const formValue = row.cctv_form_url?.trim() ? row.cctv_form_url : null
  const [photos, videos, [form]] = await Promise.all([
    admitReportMedia({ ...rule, values: photoValues, bucket: 'photos', allowedFolders: ['incidents'] }),
    admitReportMedia({ ...rule, values: (row.video_urls ?? []).filter(Boolean), bucket: 'videos', allowedFolders: ['incidents/video'] }),
    admitReportMedia({ ...rule, values: [formValue], bucket: 'photos', allowedFolders: ['incidents/cctv'] }),
  ])
  const admitted = photos.filter((ref): ref is MediaRef => ref !== null)
  return {
    photosRefused: photoValues.length - admitted.length,
    inline: admitted.slice(0, MAX_INLINE_PHOTOS),
    photosMore: Math.max(0, admitted.length - MAX_INLINE_PHOTOS),
    videoCount: videos.filter(Boolean).length,
    formOnFile: formValue !== null,
    // Only an image or a PDF goes out: the attachment takes its type from the name.
    form: form && (PHOTOS_ALLOWED_MIME as readonly string[]).includes(contentTypeFor({ name: form.key })) ? form : null,
  }
}

async function download(ref: MediaRef, maxBytes?: number): Promise<Buffer | null> {
  const signed = await getHourlySignedUrl(ref.bucket, ref.key)
  return 'url' in signed ? fetchOwnStorageImage(signed.url, maxBytes) : null
}

async function shrinkToJpeg(input: Buffer): Promise<Buffer | null> {
  try {
    const sharp = (await import('sharp')).default
    return await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' })
      .rotate()
      .resize({ width: MAX_IMAGE_SIDE, height: MAX_IMAGE_SIDE, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 80 })
      .timeout({ seconds: SHRINK_TIMEOUT_SECONDS })
      .toBuffer()
  } catch (error) {
    console.error('[ci-email] an image could not be shrunk', { error })
    return null
  }
}

/** Runs the loads in order, a few at a time. One that failed or is not done by `stopAt` is null, and none starts after it. */
async function loadBy<T>(loads: (() => Promise<T>)[], stopAt: number): Promise<(T | null)[]> {
  const done: (T | null)[] = loads.map(() => null)
  let next = 0
  const worker = async () => {
    while (next < loads.length && Date.now() < stopAt) {
      const i = next++
      try {
        done[i] = await loads[i]()
      } catch (error) {
        console.error('[ci-email] a file could not be read', { error })
      }
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(0, stopAt - Date.now())) })
  await Promise.race([Promise.all(Array.from({ length: FILES_AT_ONCE }, worker)), late])
  clearTimeout(timer)
  return [...done] // a copy: a load that finishes late changes nothing
}

/**
 * The attachments of a SENT email and what its body shows of them. The CCTV form goes first, then the photos, until the size limit.
 * Never throws for a file: one that cannot be read in time or does not fit is left out and reported in `media`.
 * `notAfter` is the send's own deadline. Staging sends nothing, so it reads nothing.
 */
export async function incidentEmailMediaForSend(
  row: IncidentEmailMediaRow, { notAfter }: { notAfter?: number } = {},
): Promise<{ media: IncidentEmailMedia; attachments: IncidentEmailAttachment[] }> {
  if (isStaging()) {
    return { media: { photoUrls: [], photosMore: 0, photosMissing: 0, photosRefused: 0, videoCount: 0, cctvForm: null }, attachments: [] }
  }
  const now = Date.now()
  const stopAt = Math.min(now + CI_EMAIL_MEDIA_TIMEOUT_MS, notAfter ?? Infinity)
  // The lookup of who uploaded a file gets a quarter of that time, so the files it does not decide can still be read.
  const files = await incidentFiles(row, now + Math.max(0, stopAt - now) / 4)
  const { form } = files

  type Loaded = { original: Buffer | null; image: Buffer | null }
  const loads: (() => Promise<Loaded>)[] = [
    async () => {
      const original = form ? await download(form, PHOTOS_MAX_BYTES) : null
      return { original, image: original && form && isImageUrl(form.key) ? await shrinkToJpeg(original) : null }
    },
    ...files.inline.map((ref) => async () => {
      const bytes = await download(ref)
      return { original: null, image: bytes ? await shrinkToJpeg(bytes) : null }
    }),
  ]
  const [loadedForm, ...loadedPhotos] = await loadBy(loads, stopAt)

  const attachments: IncidentEmailAttachment[] = []
  let room = CI_EMAIL_ATTACHMENT_MAX_BYTES
  /** Attaches the file if it still fits; `contentId` makes it an inline image. */
  const attach = (bytes: Buffer | null | undefined, filename: string, type: string, contentId?: string): boolean => {
    if (!bytes || bytes.byteLength > room) return false
    room -= bytes.byteLength
    attachments.push({ filename, content: bytes.toString('base64'), content_type: type, ...(contentId ? { content_id: contentId } : {}) })
    return true
  }

  let cctvForm: IncidentEmailMedia['cctvForm'] = files.formOnFile ? 'missing' : null
  const extension = form?.key.slice(form.key.lastIndexOf('.') + 1)
  if (form && attach(loadedForm?.original, `CCTV-request-form.${extension}`, contentTypeFor({ name: form.key }))) {
    cctvForm = { src: attach(loadedForm?.image, 'CCTV-request-form-preview.jpg', 'image/jpeg', 'cctv-form') ? 'cid:cctv-form' : null }
  }
  const photoUrls: string[] = []
  loadedPhotos.forEach((photo, i) => {
    const id = `incident-photo-${i + 1}`
    if (attach(photo?.image, `${id}.jpg`, 'image/jpeg', id)) photoUrls.push(`cid:${id}`)
  })

  const { photosMore, photosRefused, videoCount } = files
  const photosMissing = files.inline.length - photoUrls.length
  const photosLeftOut = photosMissing + photosRefused
  if (photosLeftOut > 0 || cctvForm === 'missing') {
    console.warn('[ci-email] left files out of an incident email', { photos: photosLeftOut, form: cctvForm === 'missing' })
  }
  return { media: { photoUrls, photosMore, photosMissing, photosRefused, videoCount, cctvForm }, attachments }
}

/** What a PREVIEW shows: the same files as short-lived links, with no bytes read. */
export async function incidentEmailMediaForPreview(row: IncidentEmailMediaRow): Promise<IncidentEmailMedia> {
  const files = await incidentFiles(row)
  const link = async (ref: MediaRef): Promise<string | null> => {
    const signed = await getHourlySignedUrl(ref.bucket, ref.key)
    return 'url' in signed ? signed.url : null
  }
  const [form, ...photos] = await Promise.all([files.form ? link(files.form) : null, ...files.inline.map(link)])
  const photoUrls = photos.filter((url): url is string => url !== null)
  return {
    photoUrls,
    photosMore: files.photosMore,
    photosMissing: files.inline.length - photoUrls.length,
    photosRefused: files.photosRefused,
    videoCount: files.videoCount,
    cctvForm: !files.formOnFile ? null : form && files.form ? { src: isImageUrl(files.form.key) ? form : null } : 'missing',
  }
}
