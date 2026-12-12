import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// Movement attachments (leave letters, IAS explanations, screening documents, ...) are PRIVATE: every uploader under guard-movement/forms must
// send them to the 'movement-documents' bucket, and no form may build a public URL or reach the public 'photos' bucket (#1961, #1985, #2019,
// #2035: the review of the private-attachment move never covered the form side). Static, so a new form that forgets the bucket (EagerUploader
// defaults to 'photos') fails here instead of publishing a document.
const FORMS = __dirname.replace(/__tests__$/, '')

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === '__tests__') return []
    const p = join(dir, e.name)
    if (e.isDirectory()) return sourceFiles(p)
    return /\.(tsx?|jsx?)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [p] : []
  })
}

/** Every `<EagerUploader ...>` opening tag (attributes included), found by walking braces and quotes so an arrow function inside is not mistaken for the tag end. */
function uploaderTags(src: string): string[] {
  const tags: string[] = []
  const start = /<EagerUploader\b/g
  for (let m = start.exec(src); m; m = start.exec(src)) {
    let depth = 0
    let quote = ''
    let i = m.index
    for (; i < src.length; i++) {
      const c = src[i]
      if (quote) { if (c === quote && src[i - 1] !== '\\') quote = '' ; continue }
      if (c === '"' || c === "'" || c === '`') quote = c
      else if (c === '{') depth++
      else if (c === '}') depth--
      else if (c === '>' && depth === 0 && src[i - 1] !== '=') break
    }
    tags.push(src.slice(m.index, i + 1))
  }
  return tags
}

const files = sourceFiles(FORMS)
const tagsByFile = files.map((f) => ({ file: f.slice(FORMS.length), src: readFileSync(f, 'utf8') })).map((f) => ({ ...f, tags: uploaderTags(f.src) }))

describe('guard-movement forms: attachments go to the private movement-documents bucket only', () => {
  it('finds the uploaders (the scan is not vacuous)', () => {
    expect(files.length).toBeGreaterThan(10)
    const found = tagsByFile.reduce((n, f) => n + f.tags.length, 0)
    const mentioned = tagsByFile.reduce((n, f) => n + (f.src.match(/<EagerUploader\b/g)?.length ?? 0), 0)
    expect(found).toBe(mentioned)   // the tag walker lost none
    expect(found).toBeGreaterThanOrEqual(14)
  })

  it('every EagerUploader names bucket="movement-documents" (never the default, never photos or videos)', () => {
    for (const f of tagsByFile) {
      for (const tag of f.tags) {
        expect(tag, `${f.file}: ${tag.slice(0, 80)}`).toMatch(/\bbucket="movement-documents"/)
      }
    }
  })

  it('no form builds a public URL or names the public photos bucket', () => {
    for (const f of tagsByFile) {
      expect(f.src, `${f.file} calls getPublicUrl`).not.toMatch(/getPublicUrl/)
      expect(f.src, `${f.file} names the photos bucket`).not.toMatch(/bucket\s*[:=]\s*\{?\s*['"]photos['"]|\.from\(\s*['"]photos['"]\s*\)/)
      expect(f.src, `${f.file} uploads through the public-bucket helper`).not.toMatch(/\buploadPhotoDirect\b|\buploadPhotosDirect\b|\buploadVideoDirect\b/)
    }
  })

  it('the tag scanner itself bites: a bare or photos uploader would be found', () => {
    const bad = '<EagerUploader name="x" folder="guard-movements/x" onDone={(u) => set(u)} />'
    expect(uploaderTags(bad)).toHaveLength(1)
    expect(uploaderTags(bad)[0]).not.toMatch(/bucket="movement-documents"/)
    expect(uploaderTags('<EagerUploader bucket="movement-documents" onDone={(u) => { if (u) go() }} />')[0]).toMatch(/bucket="movement-documents"/)
  })
})
