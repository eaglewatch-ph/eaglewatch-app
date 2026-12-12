// Pure helpers for the training audio-upload flow (admin module editor).
// No I/O — safe to import from both server actions and client components.

export const ALLOWED_AUDIO_EXTS = ['mp3', 'wav', 'm4a', 'aac', 'ogg'] as const
export const MAX_AUDIO_BYTES = 200 * 1024 * 1024 // 200 MB — generous headroom over NotebookLM overviews

export interface AudioFileMeta { name: string; size: number; type?: string }
export type ValidateResult = { ok: true } | { ok: false; error: string }

/** Lowercased, alnum-stripped file extension, or null when there isn't a usable one. */
export function audioExt(fileName: string): string | null {
  const dot = fileName.lastIndexOf('.')
  if (dot < 0 || dot === fileName.length - 1) return null
  const ext = fileName.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, '')
  return ext || null
}

/**
 * Validate a candidate audio file by EXTENSION allowlist + size cap.
 * Browser-reported MIME (`type`) is unreliable, so it's not the gate — the
 * extension is what determines the stored object's name anyway.
 */
export function validateAudioFile(file: AudioFileMeta): ValidateResult {
  const ext = audioExt(file.name)
  if (!ext || !(ALLOWED_AUDIO_EXTS as readonly string[]).includes(ext)) {
    return { ok: false, error: `Unsupported audio type. Use ${ALLOWED_AUDIO_EXTS.join(', ')}.` }
  }
  if (file.size <= 0) return { ok: false, error: 'That file is empty.' }
  if (file.size > MAX_AUDIO_BYTES) {
    return { ok: false, error: `File is too large (max ${Math.round(MAX_AUDIO_BYTES / 1024 / 1024)} MB).` }
  }
  return { ok: true }
}

/**
 * Storage object path for a lesson's audio: `<moduleId>/<lessonId>.<ext>`.
 * The source filename is DISCARDED beyond its extension — no path-traversal
 * surface, and keying by lesson id means a replace overwrites the same object.
 */
export function buildAudioPath(moduleId: string, lessonId: string, fileName: string): string {
  const ext = audioExt(fileName) ?? 'mp3'
  return `${moduleId}/${lessonId}.${ext}`
}
