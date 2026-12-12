import { describe, it, expect } from 'vitest'
import { isPathUnderScope, isEmployeeDocumentPath } from './path-scope'

const EMP = '11111111-2222-3333-4444-555555555555'

describe('isPathUnderScope', () => {
  it('accepts a path directly under the prefix', () => {
    expect(isPathUnderScope(`${EMP}/nbi.pdf`, EMP)).toBe(true)
  })

  it('accepts a path nested deeper under the prefix', () => {
    expect(isPathUnderScope(`work-experience/${EMP}/rec-1/cert.pdf`, `work-experience/${EMP}`)).toBe(true)
  })

  it('tolerates a prefix that already carries a trailing slash', () => {
    expect(isPathUnderScope(`${EMP}/nbi.pdf`, `${EMP}/`)).toBe(true)
  })

  // The bug this whole module exists to prevent: "abc/".startsWith("ab") is
  // true, so the separator must always be part of the compared prefix.
  it('rejects a prefix that is only a string-prefix of the first segment', () => {
    expect(isPathUnderScope(`${EMP}abc/nbi.pdf`, EMP)).toBe(false)
    expect(isPathUnderScope('11111111-2222/nbi.pdf', '11111111')).toBe(false)
  })

  it('rejects the prefix on its own, with no object under it', () => {
    expect(isPathUnderScope(`${EMP}/`, EMP)).toBe(false)
    expect(isPathUnderScope(EMP, EMP)).toBe(false)
  })

  it('rejects an empty path', () => {
    expect(isPathUnderScope('', EMP)).toBe(false)
    expect(isPathUnderScope('   ', EMP)).toBe(false)
  })

  // An empty prefix would otherwise make every path "in scope" — the exact
  // failure mode of a caller that forgot to pass the employee id.
  it('rejects an empty or slash-only prefix', () => {
    expect(isPathUnderScope(`${EMP}/nbi.pdf`, '')).toBe(false)
    expect(isPathUnderScope(`${EMP}/nbi.pdf`, '/')).toBe(false)
  })

  it('rejects .. traversal segments', () => {
    expect(isPathUnderScope(`${EMP}/../other/nbi.pdf`, EMP)).toBe(false)
    expect(isPathUnderScope(`${EMP}/sub/../../other/nbi.pdf`, EMP)).toBe(false)
  })

  it('rejects . segments and empty segments', () => {
    expect(isPathUnderScope(`${EMP}/./nbi.pdf`, EMP)).toBe(false)
    expect(isPathUnderScope(`${EMP}//nbi.pdf`, EMP)).toBe(false)
  })

  it('allows dots inside a filename', () => {
    expect(isPathUnderScope(`${EMP}/nbi..2026.pdf`, EMP)).toBe(true)
    expect(isPathUnderScope(`${EMP}/.hidden.pdf`, EMP)).toBe(true)
  })

  it('rejects a leading slash', () => {
    expect(isPathUnderScope(`/${EMP}/nbi.pdf`, EMP)).toBe(false)
  })

  it('rejects a backslash anywhere in the path', () => {
    expect(isPathUnderScope(`${EMP}/sub\\..\\nbi.pdf`, EMP)).toBe(false)
  })

  it('rejects a fully-qualified URL rather than a storage key', () => {
    expect(isPathUnderScope(`https://x.supabase.co/${EMP}/nbi.pdf`, EMP)).toBe(false)
  })
})

describe('isEmployeeDocumentPath', () => {
  it('accepts the flat <employeeId>/… convention', () => {
    expect(isEmployeeDocumentPath(`${EMP}/nbi.pdf`, EMP)).toBe(true)
  })

  it('accepts the renewals/<employeeId>/… convention', () => {
    expect(isEmployeeDocumentPath(`renewals/${EMP}/nbi.pdf`, EMP)).toBe(true)
  })

  it('rejects another employee under either convention', () => {
    const other = '99999999-8888-7777-6666-555555555555'
    expect(isEmployeeDocumentPath(`${other}/nbi.pdf`, EMP)).toBe(false)
    expect(isEmployeeDocumentPath(`renewals/${other}/nbi.pdf`, EMP)).toBe(false)
  })

  it('rejects a near-miss employee id', () => {
    expect(isEmployeeDocumentPath(`${EMP}abc/nbi.pdf`, EMP)).toBe(false)
    expect(isEmployeeDocumentPath(`renewals/${EMP}abc/nbi.pdf`, EMP)).toBe(false)
  })

  // `renewals` is a reserved top-level folder, not an employee id — a record
  // whose employee id happened to be that string must not open the whole tree.
  it('rejects the renewals folder used as an employee id', () => {
    expect(isEmployeeDocumentPath(`renewals/${EMP}/nbi.pdf`, 'renewals')).toBe(false)
  })

  it('rejects an empty employee id', () => {
    expect(isEmployeeDocumentPath(`${EMP}/nbi.pdf`, '')).toBe(false)
  })

  it('rejects traversal out of the employee folder', () => {
    expect(isEmployeeDocumentPath(`renewals/${EMP}/../../other/nbi.pdf`, EMP)).toBe(false)
  })
})

// The hr-documents convention is <area>/<employeeId>/<recordId>/<file>, so its
// callers build the prefix themselves — these assert the composed shape.
describe('isPathUnderScope — hr-documents convention', () => {
  const path = `appraisals/${EMP}/rec-1/review.pdf`

  it('accepts the right area and the right employee', () => {
    expect(isPathUnderScope(path, `appraisals/${EMP}`)).toBe(true)
  })

  it('rejects the right area but the wrong employee', () => {
    const other = '99999999-8888-7777-6666-555555555555'
    expect(isPathUnderScope(path, `appraisals/${other}`)).toBe(false)
  })

  it('rejects the right employee but the wrong area', () => {
    expect(isPathUnderScope(path, `uniform-releases/${EMP}`)).toBe(false)
  })
})
