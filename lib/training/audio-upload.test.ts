import { describe, it, expect } from 'vitest'
import {
  audioExt, validateAudioFile, buildAudioPath, MAX_AUDIO_BYTES, ALLOWED_AUDIO_EXTS,
} from './audio-upload'

describe('audioExt', () => {
  it('returns the lowercased extension', () => {
    expect(audioExt('Overview.MP3')).toBe('mp3')
    expect(audioExt('a.b.wav')).toBe('wav')
  })
  it('returns null when there is no usable extension', () => {
    expect(audioExt('noext')).toBeNull()
    expect(audioExt('trailing.')).toBeNull()
    expect(audioExt('.')).toBeNull()
  })
})

describe('validateAudioFile', () => {
  it('accepts every allowed extension within the size cap', () => {
    for (const ext of ALLOWED_AUDIO_EXTS) {
      expect(validateAudioFile({ name: `overview.${ext}`, size: 1024 })).toEqual({ ok: true })
    }
  })
  it('rejects an unsupported extension', () => {
    expect(validateAudioFile({ name: 'notes.pdf', size: 1024 }).ok).toBe(false)
  })
  it('rejects a file with no extension', () => {
    expect(validateAudioFile({ name: 'audio', size: 1024 }).ok).toBe(false)
  })
  it('rejects an empty file', () => {
    expect(validateAudioFile({ name: 'x.mp3', size: 0 }).ok).toBe(false)
  })
  it('rejects a file over the size cap', () => {
    expect(validateAudioFile({ name: 'x.mp3', size: MAX_AUDIO_BYTES + 1 }).ok).toBe(false)
  })
})

describe('buildAudioPath', () => {
  it('keys the object by module/lesson with the file extension', () => {
    expect(buildAudioPath('mod', 'les', 'Overview.WAV')).toBe('mod/les.wav')
  })
  it('never leaks the source filename (path-traversal safe)', () => {
    const p = buildAudioPath('mod', 'les', '../../etc/passwd.mp3')
    expect(p).toBe('mod/les.mp3')
    expect(p).not.toContain('..')
    expect(p).not.toContain('passwd')
  })
})
