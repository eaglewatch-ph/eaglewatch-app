// app/api/webhooks/resend/route.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createHmac } from 'crypto'

const insertMock = vi.fn()
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: () => ({ insert: insertMock }) }),
}))

import { POST } from './route'

const SECRET = 'whsec_' + Buffer.from('test-webhook-secret-key-32bytes!').toString('base64')

function signedRequest(body: string, opts: { id?: string; secretOverride?: string; badSig?: boolean; tsOffsetSec?: number } = {}): Request {
  const id = opts.id ?? 'msg_test_1'
  const ts = String(Math.floor(Date.now() / 1000) + (opts.tsOffsetSec ?? 0))
  const key = Buffer.from((opts.secretOverride ?? SECRET).slice('whsec_'.length), 'base64')
  const sig = createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64')
  return new Request('http://localhost/api/webhooks/resend', {
    method: 'POST',
    headers: {
      'svix-id': id,
      'svix-timestamp': ts,
      'svix-signature': opts.badSig ? 'v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' : `v1,${sig}`,
    },
    body,
  })
}

const BOUNCED_EVENT = JSON.stringify({
  type: 'email.bounced',
  created_at: '2026-08-14T03:00:00.000Z',
  data: {
    email_id: 're_msg_123',
    to: ['Client@Example.com', 'other@example.com'],
    subject: 'x',
    bounce: { type: 'Permanent', subType: 'Suppressed', message: 'mailbox unavailable' },
  },
})

describe('POST /api/webhooks/resend', () => {
  beforeEach(() => {
    process.env.RESEND_WEBHOOK_SECRET = SECRET
    insertMock.mockReset().mockResolvedValue({ error: null })
  })
  afterEach(() => { delete process.env.RESEND_WEBHOOK_SECRET })

  it('503s when the secret is not configured', async () => {
    delete process.env.RESEND_WEBHOOK_SECRET
    const res = await POST(signedRequest(BOUNCED_EVENT))
    expect(res.status).toBe(503)
    expect(insertMock).not.toHaveBeenCalled()
  })

  it('401s on a bad signature and stores nothing', async () => {
    const res = await POST(signedRequest(BOUNCED_EVENT, { badSig: true }))
    expect(res.status).toBe(401)
    expect(insertMock).not.toHaveBeenCalled()
  })

  it('401s on a stale timestamp', async () => {
    const res = await POST(signedRequest(BOUNCED_EVENT, { tsOffsetSec: -600 }))
    expect(res.status).toBe(401)
  })

  it('stores a bounced event with lowercased recipients and bounce fields', async () => {
    const res = await POST(signedRequest(BOUNCED_EVENT))
    expect(res.status).toBe(200)
    expect(insertMock).toHaveBeenCalledWith(expect.objectContaining({
      svix_id: 'msg_test_1',
      provider_message_id: 're_msg_123',
      event_type: 'bounced',
      recipients: ['client@example.com', 'other@example.com'],
      bounce_type: 'Permanent',
      bounce_sub_type: 'Suppressed',
      bounce_message: 'mailbox unavailable',
      occurred_at: '2026-08-14T03:00:00.000Z',
    }))
  })

  it('200s + skips storage for non-subset event types', async () => {
    const res = await POST(signedRequest(JSON.stringify({ type: 'email.opened', created_at: '2026-08-14T03:00:00.000Z', data: { email_id: 'x', to: ['a@b.co'] } })))
    expect(res.status).toBe(200)
    expect(insertMock).not.toHaveBeenCalled()
  })

  it('200s on duplicate svix_id (23505 tolerated)', async () => {
    insertMock.mockResolvedValue({ error: { code: '23505', message: 'duplicate key' } })
    const res = await POST(signedRequest(BOUNCED_EVENT))
    expect(res.status).toBe(200)
  })

  it('500s on other DB errors so Resend retries', async () => {
    insertMock.mockResolvedValue({ error: { code: 'XX000', message: 'boom' } })
    const res = await POST(signedRequest(BOUNCED_EVENT))
    expect(res.status).toBe(500)
  })

  it('400s on a verified but malformed body (missing email_id)', async () => {
    const res = await POST(signedRequest(JSON.stringify({ type: 'email.delivered', created_at: '2026-08-14T03:00:00.000Z', data: {} })))
    expect(res.status).toBe(400)
    expect(insertMock).not.toHaveBeenCalled()
  })

  it('400s on a verified but malformed body (missing created_at)', async () => {
    const res = await POST(signedRequest(JSON.stringify({ type: 'email.delivered', data: { email_id: 're_msg_123', to: ['a@b.co'] } })))
    expect(res.status).toBe(400)
    expect(insertMock).not.toHaveBeenCalled()
  })
})
