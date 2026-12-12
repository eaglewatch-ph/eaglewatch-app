// lib/monitoring/scrub-log.test.ts
import { describe, it, expect, beforeEach } from 'vitest'
import type { Log } from '@sentry/nextjs'
import {
  scrubLog,
  scrubText,
  resetLogLimiter,
  limiterSizes,
  setLogClock,
  ALLOWED_ATTRIBUTE_KEYS,
  PARAMETER_KEY_ALLOW_LIST,
  NODE_WARNING_RE,
} from './scrub-log'

const UUID = '3f2b8c1e-9a4d-4e6f-8b2a-1c5d7e9f0a3b'
const UUID2 = '7a1d2c3e-1111-4222-8333-444455556666'

let clock = 0
beforeEach(() => {
  clock = 1_000_000
  setLogClock(() => clock)
  resetLogLimiter()
})

function mk(message: string, attributes: Record<string, unknown> = {}): Log {
  return { level: 'error', message, attributes } as unknown as Log
}

describe('scrubText', () => {
  it('redacts email addresses', () => {
    expect(scrubText('[notifyAdmins] email failed juan.dela-cruz+ops@eaglewatch.ph timeout'))
      .toBe('[notifyAdmins] email failed [email] timeout')
  })

  it('redacts JWTs and bearer credentials', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'
    expect(scrubText(`session ${jwt} rejected`)).toBe('session [jwt] rejected')
    expect(scrubText('Authorization: Bearer re_live_abcdef123456')).toBe('Authorization: [redacted] [redacted]')
  })

  it('redacts long token-like runs (share tokens, API keys)', () => {
    expect(scrubText('token=Zx9kQ2mP7vL4tR8wN1bC6yH3jF5dS0aGq_-Ue')).toBe('token=[redacted]')
    expect(scrubText(`/share/${'a1'.repeat(32)} not found`)).toBe('/share/[secret] not found')
  })

  it('redacts key=value secrets of any length and PH mobile numbers', () => {
    expect(scrubText('GET /s?token=ab12&x=1 password: "hunter2" apikey=re_short'))
      .toBe('GET /s?token=[redacted]&x=1 password: "[redacted]" apikey=[redacted]')
    expect(scrubText('sms to 09171234567 and +63 917-123-4567? no: +639171234567'))
      .toBe('sms to [phone] and +63 917-123-4567? no: [phone]')
  })

  it('keeps UUIDs, tags and ordinary words', () => {
    const line = `[share-token] extend failed ci ${UUID} permission denied for table ci_share_tokens`
    expect(scrubText(line)).toBe(line)
  })
})

describe('scrubLog attribute allow-list', () => {
  it('keeps the known-safe sentry.* keys and drops everything else', () => {
    const out = scrubLog(
      mk('[x] failed', {
        'sentry.origin': 'auto.console.node',
        'sentry.release': 'abc123',
        'sentry.environment': 'production',
        'sentry.sdk.name': 'sentry.javascript.nextjs',
        'sentry.sdk.version': '10.0.0',
        'sentry.trace.parent_span_id': 'deadbeefdeadbeef',
        'unknown.key': 'value',
        whatever: 1,
      }),
    )!
    expect(out.attributes).toEqual({
      'sentry.origin': 'auto.console.node',
      'sentry.release': 'abc123',
      'sentry.environment': 'production',
      'sentry.sdk.name': 'sentry.javascript.nextjs',
      'sentry.sdk.version': '10.0.0',
      'sentry.trace.parent_span_id': 'deadbeefdeadbeef',
    })
  })

  it('drops user.* and sentry.replay_id', () => {
    const out = scrubLog(
      mk('[x] failed', {
        'user.id': UUID,
        'user.email': 'ops@eaglewatch.ph',
        'user.name': 'Juan Dela Cruz',
        'sentry.replay_id': 'r1',
      }),
    )!
    expect(out.attributes).toEqual({})
  })

  it('never lets a user.* key into the allow-list', () => {
    expect(ALLOWED_ATTRIBUTE_KEYS.some((k) => k.startsWith('user.'))).toBe(false)
    expect(ALLOWED_ATTRIBUTE_KEYS).not.toContain('sentry.replay_id')
    expect(PARAMETER_KEY_ALLOW_LIST).toContain('incident_id')
  })

  it('drops incoming ew.* keys: only derived values may carry that prefix', () => {
    const out = scrubLog(mk('[x] failed', { 'ew.id': 'Juan Dela Cruz' }))!
    expect(out.attributes).toEqual({})
  })

  it('scrubs surviving string attribute values', () => {
    const out = scrubLog(mk('[x] failed', { 'sentry.release': 'ops@eaglewatch.ph' }))!
    expect(out.attributes).toEqual({ 'sentry.release': '[email]' })
  })
})

describe('scrubLog message', () => {
  it('uses the constant template as the message and drops raw parameters', () => {
    const out = scrubLog(
      mk('[ci-status] failed for Juan Dela Cruz { id: 1 }', {
        'sentry.message.template': '[ci-status] failed for',
        'sentry.message.parameter.0': 'Juan Dela Cruz',
      }),
    )!
    expect(out.message).toBe('[ci-status] failed for')
    expect(out.attributes).toEqual({ 'sentry.message.template': '[ci-status] failed for' })
  })

  it('flattens a parameterized (String object) message', () => {
    const msg = Object.assign(new String('failed for a@b.co'), { __sentry_template_values__: ['a@b.co'] })
    const out = scrubLog({ level: 'error', message: msg } as unknown as Log)!
    expect(out.message).toBe('failed for [email]')
    expect(typeof out.message).toBe('string')
  })

  it('truncates a single-arg (interpolated) message to the tag + 160 chars, scrubbed, flagged', () => {
    const long = `[notify] ${'word '.repeat(60)}ops@eaglewatch.ph`
    const out = scrubLog(mk(long))!
    const msg = String(out.message)
    expect(msg.startsWith('[notify] word')).toBe(true)
    expect(msg.length).toBeLessThanOrEqual('[notify]'.length + 160)
    expect(out.attributes).toEqual({ 'ew.truncated': true })
  })

  it('scrubs a short single-arg message and does not flag it', () => {
    const out = scrubLog(mk('[x] failed for ops@eaglewatch.ph'))!
    expect(out.message).toBe('[x] failed for [email]')
    expect(out.attributes).toEqual({})
  })

  it('scrubs secrets that straddle the truncation boundary before cutting', () => {
    const out = scrubLog(mk(`[x] ${'a'.repeat(150)} token=${'Q'.repeat(60)}`))!
    expect(String(out.message)).not.toContain('QQQQ')
  })

  it('cuts a template with a long interpolated tail to the tag + 160 chars and flags it', () => {
    const tail = 'Juan Dela Cruz '.repeat(20) + 'ENDMARKER'
    const out = scrubLog(mk('m', { 'sentry.message.template': `[x] failed for ${tail}`, 'sentry.message.parameter.0': new Error('boom') }))!
    expect(String(out.message).length).toBe('[x]'.length + 160)
    expect(String(out.message).startsWith('[x] failed for Juan')).toBe(true)
    expect(out.attributes).toMatchObject({ 'ew.truncated': true })
    // The template attribute carries the bounded message, not the full template.
    expect((out.attributes as Record<string, unknown>)['sentry.message.template']).toBe(out.message)
    // Nothing in the complete outgoing payload may hold the long tail.
    expect(JSON.stringify(out)).not.toContain(tail.slice(0, 200))
    expect(JSON.stringify(out)).not.toContain('ENDMARKER')
  })

  it('keeps the long template out of the cap summary line too', () => {
    const tail = 'Juan Dela Cruz '.repeat(25)
    let summary: Log | null = null
    for (let i = 0; i < 22; i++) {
      const out = scrubLog(mk('m', { 'sentry.message.template': `[x] ${i} ${tail}` }))
      if (out && (out.attributes as Record<string, unknown>)['ew.dropped']) summary = out
    }
    expect(summary).not.toBeNull()
    expect(JSON.stringify(summary)).not.toContain('Juan')
  })

  it('still applies the deny patterns to template text', () => {
    const out = scrubLog(mk('m', { 'sentry.message.template': '[x] sent to ops@eaglewatch.ph token=abc' }))!
    expect(out.message).toBe('[x] sent to [email] token=[redacted]')
  })
})

describe('scrubLog derived ew.* attributes', () => {
  it('keeps only allow-listed keys with safe values, first occurrence wins', () => {
    const out = scrubLog(
      mk('m', {
        'sentry.message.template': '[ci] x',
        'sentry.message.parameter.1': { id: UUID, ci_id: UUID2, status: 'failed', count: 3, ok: true, name: 'Juan', attempt: 2 },
        'sentry.message.parameter.2': { id: UUID2, table: 'ci_share_tokens' },
        'sentry.message.parameter.0': { kind: 'email' },
      }),
    )!
    expect(out.attributes).toEqual({
      'sentry.message.template': '[ci] x',
      'ew.kind': 'email',
      'ew.id': UUID,
      'ew.ci_id': UUID2,
      'ew.status': 'failed',
      'ew.count': 3,
      'ew.attempt': 2,
      'ew.table': 'ci_share_tokens',
    })
  })

  it('accepts booleans only for allow-listed keys, rejects unsafe values', () => {
    const out = scrubLog(
      mk('m', {
        'sentry.message.template': '[x] y',
        'sentry.message.parameter.0': {
          id: 'Juan Dela Cruz',
          user_id: 'a@b.co',
          code: 'x'.repeat(41),
          count: Number.NaN,
          status: { nested: 1 },
          batch_id: true,
        },
      }),
    )!
    expect(out.attributes).toEqual({ 'sentry.message.template': '[x] y', 'ew.batch_id': true })
  })

  it('keeps camelCase id keys under their original name, only with safe values', () => {
    const ok = scrubLog(mk('m', { 'sentry.message.template': '[x] y', 'sentry.message.parameter.0': { employeeId: UUID, surface: 'portal', request_id: UUID2 } }))!
    expect(ok.attributes).toMatchObject({ 'ew.employeeId': UUID, 'ew.surface': 'portal', 'ew.request_id': UUID2 })
    const bad = scrubLog(mk('m', { 'sentry.message.template': '[x] z', 'sentry.message.parameter.0': { employeeId: 'Juan Dela Cruz' } }))!
    expect(bad.attributes).not.toHaveProperty('ew.employeeId')
    expect(JSON.stringify(bad)).not.toContain('Juan')
  })

  it('keeps the structured-arg id / enum / number keys under their own name', () => {
    const out = scrubLog(
      mk('m', {
        'sentry.message.template': '[awol] x',
        'sentry.message.parameter.0': {
          guardId: UUID,
          caseId: UUID2,
          noticeId: UUID,
          listKey: 'guard_status',
          cronKey: 'awol-sweep',
          action: 'createBillingBatch',
          chunkStart: 100,
          chunkEnd: 200,
          cap: 50,
          fromDate: '2026-10-01',
          droppedPairs: 3,
          rbtdId: UUID2,
        },
      }),
    )!
    expect(out.attributes).toMatchObject({
      'ew.guardId': UUID,
      'ew.caseId': UUID2,
      'ew.noticeId': UUID,
      'ew.listKey': 'guard_status',
      'ew.cronKey': 'awol-sweep',
      'ew.action': 'createBillingBatch',
      'ew.chunkStart': 100,
      'ew.chunkEnd': 200,
      'ew.cap': 50,
      'ew.fromDate': '2026-10-01',
      'ew.droppedPairs': 3,
      'ew.rbtdId': UUID2,
    })
  })

  it('rejects free text under every new key (a name, an email, a sentence)', () => {
    const keys = PARAMETER_KEY_ALLOW_LIST.filter((k) => !['id', 'code', 'status', 'count', 'table', 'kind', 'attempt'].includes(k))
    const out = scrubLog(
      mk('m', {
        'sentry.message.template': '[x] y',
        'sentry.message.parameter.0': Object.fromEntries(keys.map((k) => [k, 'Juan Dela Cruz'])),
        'sentry.message.parameter.1': Object.fromEntries(keys.map((k) => [k, 'juan@eaglewatch.ph'])),
      }),
    )!
    expect(out.attributes).toEqual({ 'sentry.message.template': '[x] y' })
  })

  it('does not emit a boolean ew.truncated for a count argument: that key is the message-cut flag only', () => {
    expect(PARAMETER_KEY_ALLOW_LIST).not.toContain('truncated')
    const out = scrubLog(mk('m', { 'sentry.message.template': '[x] y', 'sentry.message.parameter.0': { truncated: 4 } }))!
    expect(out.attributes).not.toHaveProperty('ew.truncated')
  })

  it('SHAPE ONLY: a single-token free-text value under a label/context/source key DOES pass — safety rests on call sites passing code constants', () => {
    const out = scrubLog(
      mk('m', {
        'sentry.message.template': '[x] y',
        'sentry.message.parameter.0': { label: 'Maria', context: 'Santos', source: 'juan' },
      }),
    )!
    expect(out.attributes).toMatchObject({ 'ew.label': 'Maria', 'ew.context': 'Santos', 'ew.source': 'juan' })
    // …while anything with a space or an email shape does not (rejected by the shape check / scrubbed).
    const bad = scrubLog(mk('m', { 'sentry.message.template': '[x] z', 'sentry.message.parameter.0': { label: 'Maria Santos' } }))!
    expect(bad.attributes).not.toHaveProperty('ew.label')
  })

  it('never allow-lists a key that names free text', () => {
    for (const bad of ['message', 'name', 'full_name', 'email', 'recipient', 'recipients', 'narrative', 'detail', 'details', 'hint', 'body', 'subject', 'title', 'note', 'reason']) {
      expect(PARAMETER_KEY_ALLOW_LIST).not.toContain(bad)
    }
  })

  it('reduces an Error to ew.error_code + ew.error_name, never its text', () => {
    const err = Object.assign(new Error('Key (full_name)=(Juan Dela Cruz) already exists'), { code: '23505' })
    const log = mk('[roster] insert failed Error: Key (full_name)=(Juan Dela Cruz) already exists', {
      'sentry.message.template': '[roster] insert failed',
      'sentry.message.parameter.0': err,
    })
    const out = scrubLog(log)!
    expect(out.attributes).toMatchObject({ 'ew.error_code': '23505', 'ew.error_name': 'Error' })
    expect(JSON.stringify(out)).not.toContain('Juan')
    expect(JSON.stringify(out)).not.toContain('full_name')
  })

  it('reduces an `error` field (PostgREST-like) to code and name only', () => {
    const out = scrubLog(
      mk('m', {
        'sentry.message.template': '[roster] load failed',
        'sentry.message.parameter.0': {
          id: UUID,
          error: { code: 'PGRST116', message: 'Juan Dela Cruz not found', name: 'PostgrestError' },
        },
      }),
    )!
    expect(out.attributes).toMatchObject({ 'ew.id': UUID, 'ew.error_code': 'PGRST116', 'ew.error_name': 'PostgrestError' })
    expect(JSON.stringify(out)).not.toContain('Juan')
  })

  it('drops an error name that is a phone number or a long token, keeps known names', () => {
    const named = (name: string) => Object.assign(new Error('x'), { name })
    const attrs = (name: string) => scrubLog(mk('m', { 'sentry.message.template': `[x] ${name}`, 'sentry.message.parameter.0': named(name) }))!.attributes
    expect(attrs('09171234567')).not.toHaveProperty('ew.error_name')
    expect(attrs('a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6')).not.toHaveProperty('ew.error_name')
    expect(attrs('Juan Dela Cruz')).not.toHaveProperty('ew.error_name')
    expect(attrs('PostgrestError')).toMatchObject({ 'ew.error_name': 'PostgrestError' })
    expect(attrs('ValidationException')).toMatchObject({ 'ew.error_name': 'ValidationException' })
    expect(attrs('Error')).toMatchObject({ 'ew.error_name': 'Error' })
  })

  it('scrubs derived string values as a final pass (a long error name that fits the pattern)', () => {
    const name = 'A'.repeat(40) + 'Error'
    const out = scrubLog(mk('m', { 'sentry.message.template': '[x] y', 'sentry.message.parameter.0': Object.assign(new Error('x'), { name }) }))!
    expect(JSON.stringify(out)).not.toContain('AAAAAAAAAA')
  })

  it('rejects an error code that is not a SQLSTATE / PGRST code', () => {
    const err = Object.assign(new Error('x'), { code: 'Juan Dela Cruz' })
    const out = scrubLog(mk('m', { 'sentry.message.template': '[x] y', 'sentry.message.parameter.0': err }))!
    expect(out.attributes).not.toHaveProperty('ew.error_code')
  })
})

describe('scrubLog burst control', () => {
  it('drops a repeat of the same (message, ew.id) within 60s and passes it again after', () => {
    const line = () => mk('[x] same', { 'sentry.message.template': '[x] same', 'sentry.message.parameter.0': { id: UUID } })
    expect(scrubLog(line())).not.toBeNull()
    clock += 30_000
    expect(scrubLog(line())).toBeNull()
    clock += 31_000
    expect(scrubLog(line())).not.toBeNull()
  })

  it('dedupes two lines that differ only in a numeric attribute (a ticking counter must not drain the tag bucket)', () => {
    const line = (count: number) =>
      mk('[x] same', { 'sentry.message.template': '[x] same', 'sentry.message.parameter.0': { guardId: UUID, count, attempt: count, deferred: count } })
    expect(scrubLog(line(1))).not.toBeNull()
    expect(scrubLog(line(2))).toBeNull()
    expect(scrubLog(line(3))).toBeNull()
  })

  it('does not dedupe two numeric record ids: changeId 7 and 8 failing with the same code both emit (key-chosen, not type-chosen)', () => {
    const line = (changeId: number, count = 1) =>
      mk('[option-lists] option_list_undo failed', {
        'sentry.message.template': '[option-lists] option_list_undo failed',
        'sentry.message.parameter.0': { changeId, id: changeId, error: { message: 'x', code: '57014' }, count },
      })
    expect(scrubLog(line(7))).not.toBeNull()
    expect(scrubLog(line(8))).not.toBeNull()
    expect(scrubLog(line(7, 9))).toBeNull() // same id, only the counter moved
  })

  it('does not dedupe the same message for a different guardId / caseId (structured ids, constant message)', () => {
    const line = (p: Record<string, unknown>) => mk('[x] same', { 'sentry.message.template': '[x] same', 'sentry.message.parameter.0': p })
    expect(scrubLog(line({ guardId: UUID }))).not.toBeNull()
    expect(scrubLog(line({ guardId: UUID2 }))).not.toBeNull()
    expect(scrubLog(line({ guardId: UUID }))).toBeNull()
    expect(scrubLog(line({ caseId: UUID }))).not.toBeNull()
  })

  it('does not dedupe the same message for a different id', () => {
    const line = (id: string) => mk('[x] same', { 'sentry.message.template': '[x] same', 'sentry.message.parameter.0': { id } })
    expect(scrubLog(line(UUID))).not.toBeNull()
    expect(scrubLog(line(UUID2))).not.toBeNull()
  })

  it('caps at 20 per tag per minute with one summary line, tags independent', () => {
    const sent = []
    for (let i = 0; i < 25; i++) sent.push(scrubLog(mk(`[a] line ${i}`)))
    expect(sent.slice(0, 20).every((l) => l !== null)).toBe(true)
    expect(sent[20]!.message).toBe('[a] … further lines dropped this minute (cap 20)')
    expect(sent[20]!.attributes).toMatchObject({ 'ew.dropped': true })
    expect(sent.slice(21).every((l) => l === null)).toBe(true)

    expect(scrubLog(mk('[b] line 0'))).not.toBeNull()

    clock += 61_000
    expect(scrubLog(mk('[a] line later'))).not.toBeNull()
  })

  it('still throttles a new tag after 500 old tags have expired', () => {
    for (let i = 0; i < 500; i++) scrubLog(mk(`[old${i}] x`))
    clock += 61_000
    const sent = []
    for (let i = 0; i < 25; i++) sent.push(scrubLog(mk(`[fresh] n ${i}`)))
    expect(sent.filter((l) => l !== null)).toHaveLength(21)
    expect(sent[20]!.attributes).toMatchObject({ 'ew.dropped': true })
  })

  it('still throttles when more than 500 tags are all live', () => {
    for (let i = 0; i < 600; i++) scrubLog(mk(`[live${i}] x`))
    const sent = []
    for (let i = 0; i < 25; i++) sent.push(scrubLog(mk(`[fresh] n ${i}`)))
    expect(sent.filter((l) => l !== null)).toHaveLength(21)
  })

  it('keeps both limiter maps at or under 500 entries, evicting the least recently touched', () => {
    for (let i = 0; i < 1200; i++) scrubLog(mk(`[tag${i}] x`))
    expect(limiterSizes().buckets).toBeLessThanOrEqual(500)
    expect(limiterSizes().recent).toBeLessThanOrEqual(500)
    // The newest line is still deduped; the oldest tag was evicted and passes again.
    expect(scrubLog(mk('[tag1199] x'))).toBeNull()
    expect(scrubLog(mk('[tag0] x'))).not.toBeNull()
  })

  it('treats untagged lines as one bucket', () => {
    const sent = []
    for (let i = 0; i < 22; i++) sent.push(scrubLog(mk(`untagged ${i}`)))
    expect(sent.filter((l) => l !== null)).toHaveLength(21)
    expect(sent[20]!.attributes).toMatchObject({ 'ew.dropped': true })
  })

  it('emits the summary only once per window', () => {
    let summaries = 0
    for (let i = 0; i < 60; i++) {
      const l = scrubLog(mk(`[a] n ${i}`))
      if (l && (l.attributes as Record<string, unknown>)['ew.dropped']) summaries++
    }
    expect(summaries).toBe(1)
  })
})

describe('scrubLog Node runtime warnings', () => {
  const warning =
    '(node:6) ExperimentalWarning: vm.USE_MAIN_CONTEXT_DEFAULT_LOADER is an experimental feature and might change at any time (Use `node --trace-warnings ...` to show where the warning was created)'

  it('drops Node process warnings', () => {
    expect(NODE_WARNING_RE.test(warning)).toBe(true)
    expect(scrubLog(mk(warning))).toBeNull()
  })

  it('keeps an app line that merely mentions a Warning, and does not consume the untagged bucket', () => {
    for (let i = 0; i < 50; i++) expect(scrubLog(mk(warning))).toBeNull()
    const out = scrubLog(mk('[ci-status] stale cache Warning: retrying'))
    expect(out!.message).toBe('[ci-status] stale cache Warning: retrying')
    const untagged = []
    for (let i = 0; i < 20; i++) untagged.push(scrubLog(mk(`untagged ${i}`)))
    expect(untagged.every((l) => l !== null)).toBe(true)
  })
})
