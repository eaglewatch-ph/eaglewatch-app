import { beforeEach, describe, expect, it, vi } from 'vitest'

// link_profile_via_guard_code can now answer `already_linked_elsewhere` (the login already belongs to another employee), and can be aborted
// by a lock cycle (40P01). The admin notification must say which, and the user must never see the raw database error.

const m = vi.hoisted(() => ({
  linkResult: { data: { outcome: 'linked', employee_id: 'emp-1' } as unknown, error: null as unknown },
  own: { data: { status: 'pending', profile_form_submitted_at: null } as unknown, error: null as unknown },
  // What the profile re-read AFTER a failed link RPC returns (null = same as the first read).
  ownAfterLink: null as null | { data: unknown; error: unknown },
  ownReads: 0,
  rpcCalls: [] as string[],
  savedStamp: '2026-11-27T00:00:00Z' as string | null,
  saveResult: null as null | { data: unknown; error: unknown },
  rpcArgs: [] as Array<{ fn: string; args: Record<string, unknown> | undefined }>,
  notifyAdmins: vi.fn(async (_p: unknown) => undefined),
  factsToPayload: vi.fn((_f: unknown) => ({})),
  logAuditEvent: vi.fn(async (_e: unknown) => undefined),
  checkRateLimit: vi.fn(async (_o: unknown) => ({ allowed: true, remaining: 0 }) as { allowed: true; remaining: number } | { allowed: false; retryAfter: number; limit: number }),
  employeeReads: 0,
  // auth_login_is_self_signup's answer (false = a login the app made or a Google one).
  markerCalls: [] as Array<{ fn: string; args: Record<string, unknown> | undefined }>,
  selfSignup: { data: false as unknown, error: null as unknown },
  redirect: vi.fn((to: string) => { throw new Error(`REDIRECT:${to}`) }),
  // What next/server `after` was handed: it runs the callback at once and keeps the promise it returned.
  afterWork: [] as Array<Promise<unknown>>,
}))

vi.mock('next/navigation', () => ({ redirect: m.redirect }))
vi.mock('next/server', () => ({ after: (cb: () => unknown) => { m.afterWork.push(Promise.resolve(cb())) } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: m.notifyAdmins }))
vi.mock('@/lib/notifications/facts', () => ({ factsToPayload: m.factsToPayload }))
vi.mock('@/lib/rate-limit/check', () => ({ checkRateLimit: m.checkRateLimit }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: m.logAuditEvent,
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => 'x' }) }),
  readClientHints: async () => ({ ip: '203.0.113.9', userAgent: 'vitest-agent' }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: async (fn: string, args?: Record<string, unknown>) => { m.markerCalls.push({ fn, args }); return m.selfSignup } }) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'user-1', email: 'juan@example.invalid' } } }) },
    from: (table: string) => ({ select: () => ({ eq: () => ({ maybeSingle: async () => (table === 'employees' ? (m.employeeReads++, { data: null, error: null }) : ++m.ownReads > 1 && m.ownAfterLink ? m.ownAfterLink : m.own) }) }) }),
    rpc: async (fn: string, args?: Record<string, unknown>) => { m.rpcCalls.push(fn); m.rpcArgs.push({ fn, args }); return fn === 'link_profile_for_setup' ? m.linkResult : m.saveResult ?? { data: m.savedStamp, error: null } },
  }),
}))

import { submitProfileSetup } from '../actions'

function form(renderedStamp = ''): FormData {
  const fd = new FormData()
  for (const [k, v] of Object.entries({ rendered_for: 'user-1', rendered_stamp: renderedStamp, guard_code_input: 'G-1', first_name: 'Juan', last_name: 'Dela Cruz', contact_number: '09000000001' })) fd.set(k, v)
  return fd
}

beforeEach(() => {
  vi.clearAllMocks()
  m.linkResult = { data: { outcome: 'linked', employee_id: 'emp-1' }, error: null }
  m.own = { data: { status: 'pending', profile_form_submitted_at: null }, error: null }
  m.ownAfterLink = null
  m.ownReads = 0
  m.rpcCalls = []
  m.rpcArgs = []
  m.savedStamp = '2026-11-27T00:00:00Z'
  m.saveResult = null
  m.checkRateLimit.mockResolvedValue({ allowed: true, remaining: 0 })
  m.employeeReads = 0
  m.selfSignup = { data: false, error: null }
  m.markerCalls = []
  m.afterWork = []
})

describe('submitProfileSetup — link outcomes', () => {
  // Catches (#2928): `void notifyAdmins(...)` then redirect, so on serverless the function could freeze before the admin notice was inserted
  // (notifyAdmins awaits a registry lookup first) and the admins never heard about the pending login.
  it('hands the admin notice to after(), which stays open until the notice is delivered, and still redirects', async () => {
    let release!: () => void
    m.notifyAdmins.mockImplementationOnce(() => new Promise<undefined>((r) => { release = () => r(undefined) }))
    m.linkResult = { data: { outcome: 'needs_admin_link', employee_id: 'emp-1' }, error: null }
    await expect(submitProfileSetup({}, form())).rejects.toThrow('REDIRECT:/pending')
    expect(m.afterWork).toHaveLength(1)
    let settled = false
    void m.afterWork[0].then(() => { settled = true })
    await new Promise((r) => setTimeout(r, 0))
    expect(settled).toBe(false)
    release()
    await m.afterWork[0]
    expect(settled).toBe(true)
  })

  it('a failing admin notice is logged inside after() and never breaks the redirect', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    m.notifyAdmins.mockRejectedValueOnce(new Error('registry down'))
    m.linkResult = { data: { outcome: 'needs_admin_link', employee_id: 'emp-1' }, error: null }
    await expect(submitProfileSetup({}, form())).rejects.toThrow('REDIRECT:/pending')
    await expect(m.afterWork[0]).resolves.toBeUndefined()
    expect(err).toHaveBeenCalled()
    err.mockRestore()
  })

  it('already_linked_elsewhere notifies admins with the holder-conflict reason and lands the user on /pending', async () => {
    m.linkResult = { data: { outcome: 'already_linked_elsewhere', employee_id: 'emp-1' }, error: null }
    await expect(submitProfileSetup({}, form())).rejects.toThrow('REDIRECT:/pending')
    expect(m.notifyAdmins).toHaveBeenCalledTimes(1)
    const arg = m.notifyAdmins.mock.calls[0][0] as { body: string; payload: { reason: string } }
    expect(arg.body).toContain('already linked to another employee')
    expect(arg.body).not.toContain('could not be linked automatically (the employee already has a login, or the name differs)')
    expect(arg.body).not.toContain('not found')
    expect(arg.payload.reason).toBe('already_linked_elsewhere')
  })

  // Catches (R2-B4): an offboarded login writing an admin notice ("not found among active employees") on every submission.
  it('inactive lands the user on /pending and sends no admin notice', async () => {
    m.linkResult = { data: { outcome: 'inactive', employee_id: null }, error: null }
    await expect(submitProfileSetup({}, form())).rejects.toThrow('REDIRECT:/pending')
    expect(m.notifyAdmins).not.toHaveBeenCalled()
  })

  // Catches (R1-B4 / R2-B2): an SA/supervisor held for an admin showing the wrong reason ("didn't auto-confirm" / "not found").
  it('needs_admin_link notifies admins that an SA/supervisor needs an admin link and lands the user on /pending', async () => {
    m.linkResult = { data: { outcome: 'needs_admin_link', employee_id: 'emp-1' }, error: null }
    await expect(submitProfileSetup({}, form())).rejects.toThrow('REDIRECT:/pending')
    const arg = m.notifyAdmins.mock.calls[0][0] as { body: string; payload: { reason: string } }
    expect(arg.body).toContain('This employee is a Security Assistant or Supervisor, so an admin must link the account in Manage Users')
    expect(arg.payload.reason).toBe('needs_admin_link')
  })

  // Catches (R5-F1, R6-B1, R6-F1): a refused self sign-up login (a stranger's password may open it) being sent on as a plain pending
  // submission with the "name didn't auto-confirm" admin text, or answered inline after the save moved the stored stamp (the open form then
  // cannot be resubmitted), or leaving no admin told. It goes to /pending with its own admin notice, like every other post-save outcome.
  it('self_signup lands on /pending and sends one admin notice with the self-sign-up text', async () => {
    m.linkResult = { data: { outcome: 'self_signup', employee_id: null }, error: null }
    await expect(submitProfileSetup({}, form())).rejects.toThrow('REDIRECT:/pending')
    expect(m.notifyAdmins).toHaveBeenCalledTimes(1)
    const arg = m.notifyAdmins.mock.calls[0][0] as { type: string; priority: string; title: string; body: string; payload: { reason: string } }
    expect(arg.type).toBe('account_link_pending')
    expect(arg.body).toContain('this login was not created for that employee by the app')
    expect(arg.body).not.toContain('could not be linked automatically (the employee already has a login, or the name differs)')
    expect(arg.payload.reason).toBe('self_signup')
    // Catches (R7-F1): the possible-takeover notice went out at medium priority under the generic "Account link pending" title, ranked below an
    // ordinary name mismatch and not saying which guard code it concerns (the database answers employee_id null for self_signup).
    expect(arg.priority).toBe('high')
    expect(arg.title).toContain("can't be linked safely") // #2929: true for all three arms, not only a password sign-up
    expect(arg.title).toContain('check it in Manage Users')
    expect(arg.title).toContain('G-1')
    // Catches (R7-B2): the text said "Delete this login", but a submitted profile's only button is "Delete — force re-submit", which keeps the
    // Auth login; the admin must run it and then the permanent Delete it turns into, or the stranger-held login survives.
    expect(arg.body).toContain('Delete — force re-submit')
    expect(arg.body).toContain('then Delete account')
  })

  it('a name mismatch keeps its own text (the new branch does not swallow it)', async () => {
    m.linkResult = { data: { outcome: 'name_mismatch', employee_id: 'emp-1' }, error: null }
    await expect(submitProfileSetup({}, form())).rejects.toThrow('REDIRECT:/pending')
    expect((m.notifyAdmins.mock.calls[0][0] as { body: string }).body).toContain('could not be linked automatically (the employee already has a login, or the name differs)')
  })

  // Catches (R3-B1 / R3-B2): the save committed and the link step then failed; the form stayed on screen with its old rendered stamp and values,
  // so a retry was refused as "details changed" (or, with a handed-back stamp, restored the old values). The person lands on /pending (their
  // saved details, Edit my details renders a fresh stamp) and admins get the notice a successful save sends. Never the raw database error.
  it('a link error after the saved details sends the first-submit admin notice and lands on /pending', async () => {
    m.linkResult = { data: null, error: { code: '40P01', message: 'deadlock detected: Process 123 waits for ShareLock on transaction 456' } }
    await expect(submitProfileSetup({}, form())).rejects.toThrow('REDIRECT:/pending')
    expect(m.notifyAdmins).toHaveBeenCalledTimes(1)
    const arg = m.notifyAdmins.mock.calls[0][0] as { title: string; body: string; payload: { reason: string; edited?: boolean } }
    expect(arg.title).toBe('Account link pending: Dela Cruz, Juan')
    expect(arg.payload.edited).toBeUndefined()
    expect(arg.body).not.toContain('deadlock')
    expect(arg.body).not.toContain('not found')
  })

  it('any other link error after an edit sends the "details updated" notice and lands on /pending', async () => {
    m.own = { data: { status: 'pending', profile_form_submitted_at: '2026-11-01T00:00:00Z' }, error: null }
    m.linkResult = { data: null, error: { code: 'XX000', message: 'internal error: relation foo' } }
    await expect(submitProfileSetup({}, form('2026-11-01T00:00:00Z'))).rejects.toThrow('REDIRECT:/pending')
    const arg = m.notifyAdmins.mock.calls[0][0] as { title: string; body: string; payload: { edited?: boolean } }
    expect(arg.title).toBe('Sign-up details updated: Dela Cruz, Juan')
    expect(arg.payload.edited).toBe(true)
    expect(arg.body).not.toContain('internal error')
  })

  // Catches (#2694): the link RPC committed (account active) but its response was lost, so admins got a false "automatic link check did not
  // complete" notice for an account that needs no linking. The caller's own status is re-read; active takes the already_active path.
  it('a link error whose re-read shows the account active goes to /dashboard with no admin notice', async () => {
    m.linkResult = { data: null, error: { message: 'fetch failed' } }
    m.ownAfterLink = { data: { status: 'active', profile_form_submitted_at: '2026-11-27T00:00:00Z' }, error: null }
    await expect(submitProfileSetup({}, form())).rejects.toThrow('REDIRECT:/dashboard')
    expect(m.notifyAdmins).not.toHaveBeenCalled()
  })

  // Catches (#2833): a lost link reply on an account that is active now made the action write a second "Linked to employee" row (pairing the
  // employee it read back with the form's guard code) even when an admin had linked the account. The link's own row is written by the RPC in its
  // transaction; the action writes nothing and does not even read the employee back.
  it('a lost-response link on an active account writes no audit event and reads no employee', async () => {
    m.linkResult = { data: null, error: { message: 'fetch failed' } }
    m.ownAfterLink = { data: { status: 'active', profile_form_submitted_at: '2026-11-27T00:00:00Z' }, error: null }
    await expect(submitProfileSetup({}, form())).rejects.toThrow('REDIRECT:/dashboard')
    expect(m.logAuditEvent).not.toHaveBeenCalled()
    expect(m.employeeReads).toBe(0)
    expect(m.notifyAdmins).not.toHaveBeenCalled()
  })

  // Catches (#2833): the action going back to writing its own row after a 'linked' answer, next to the one the RPC wrote in its transaction.
  it('a linked answer writes no audit event from the action (the RPC wrote it)', async () => {
    await expect(submitProfileSetup({}, form())).rejects.toThrow('REDIRECT:/dashboard')
    expect(m.logAuditEvent).not.toHaveBeenCalled()
  })

  // Catches (#2833): the audit row losing its client hints (the RPC cannot see the request headers itself).
  it('the link RPC receives the request ip and user agent as p_audit, and no actor', async () => {
    await expect(submitProfileSetup({}, form())).rejects.toThrow('REDIRECT:/dashboard')
    expect(m.rpcArgs.find((c) => c.fn === 'link_profile_for_setup')?.args?.p_audit).toEqual({ ip: '203.0.113.9', user_agent: 'vitest-agent' })
  })

  // A genuine already_active (the RPC answered) must not claim a link this request did not make.
  it('an already_active answer from the link step writes no audit event', async () => {
    m.linkResult = { data: { outcome: 'already_active', employee_id: 'emp-1' }, error: null }
    await expect(submitProfileSetup({}, form())).rejects.toThrow('REDIRECT:/dashboard')
    expect(m.logAuditEvent).not.toHaveBeenCalled()
  })

  it('a link error whose re-read shows the account still pending keeps the link_failed notice and /pending', async () => {
    m.linkResult = { data: null, error: { message: 'fetch failed' } }
    m.ownAfterLink = { data: { status: 'pending', profile_form_submitted_at: '2026-11-27T00:00:00Z' }, error: null }
    await expect(submitProfileSetup({}, form())).rejects.toThrow('REDIRECT:/pending')
    expect((m.notifyAdmins.mock.calls[0][0] as { payload: { reason: string } }).payload.reason).toBe('link_failed')
  })

  it('a link error whose re-read itself fails keeps the link_failed notice and /pending', async () => {
    m.linkResult = { data: null, error: { message: 'fetch failed' } }
    m.ownAfterLink = { data: null, error: { message: 'network' } }
    await expect(submitProfileSetup({}, form())).rejects.toThrow('REDIRECT:/pending')
    expect(m.notifyAdmins).toHaveBeenCalledTimes(1)
  })

  // Catches (R4-B1): after the limiter refuses (20 link attempts an hour), every further save sent another admin inbox row plus an email.
  // Catches (#2691): the first refusal after a saved correction sending admins nothing, so changed details sat unseen.
  // So: at most ONE notice per login per hour, gated by its own rate-limit slot.
  const LIMITED = { code: 'P0001', message: 'Too many account-link attempts. Please wait about 42 minute(s) and try again.' }

  it('the first limiter refusal in the hour lands on /pending with exactly one plain-words admin notice', async () => {
    m.own = { data: { status: 'pending', profile_form_submitted_at: '2026-11-01T00:00:00Z' }, error: null }
    m.linkResult = { data: null, error: LIMITED }
    await expect(submitProfileSetup({}, form('2026-11-01T00:00:00Z'))).rejects.toThrow('REDIRECT:/pending')
    expect(m.checkRateLimit).toHaveBeenCalledWith({ key: 'profile_link_notice:user-1', limit: 1, windowSeconds: 3600 })
    expect(m.notifyAdmins).toHaveBeenCalledTimes(1)
    const arg = m.notifyAdmins.mock.calls[0][0] as { title: string; body: string; payload: { reason: string; edited?: boolean } }
    expect(arg.payload.reason).toBe('rate_limited')
    expect(arg.payload.edited).toBe(true)
    expect(arg.title).toBe('Sign-up details updated: Dela Cruz, Juan')
    expect(arg.body).toContain('paused after too many attempts')
    expect(arg.body).toContain('Manage Users')
    expect(arg.body).not.toContain('Too many account-link attempts')
    expect(arg.body).not.toContain('42 minute')
  })

  it('a further limiter refusal in the same hour lands on /pending and sends no admin notice', async () => {
    m.own = { data: { status: 'pending', profile_form_submitted_at: '2026-11-01T00:00:00Z' }, error: null }
    m.linkResult = { data: null, error: LIMITED }
    m.checkRateLimit.mockResolvedValue({ allowed: false, retryAfter: 1800, limit: 1 })
    await expect(submitProfileSetup({}, form('2026-11-01T00:00:00Z'))).rejects.toThrow('REDIRECT:/pending')
    expect(m.checkRateLimit).toHaveBeenCalledWith({ key: 'profile_link_notice:user-1', limit: 1, windowSeconds: 3600 })
    expect(m.notifyAdmins).not.toHaveBeenCalled()
  })

  // Only the limiter's exact raise is quiet: another P0001 text, or the same text under another code, still notifies.
  it('a different P0001 message still sends the notice', async () => {
    m.linkResult = { data: null, error: { code: 'P0001', message: 'Too many attempts' } }
    await expect(submitProfileSetup({}, form())).rejects.toThrow('REDIRECT:/pending')
    expect(m.notifyAdmins).toHaveBeenCalledTimes(1)
  })

  // Before any save committed the original rendered stamp is still right, so the form keeps its error.
  it('an account read error before the save still returns the error and sends no notice', async () => {
    m.own = { data: null, error: { message: 'boom' } }
    const res = await submitProfileSetup({}, form())
    expect(res).toEqual({ error: "Couldn't read your account — try again." })
    expect(m.rpcCalls).toEqual([])
    expect(m.notifyAdmins).not.toHaveBeenCalled()
  })
})

describe('submitProfileSetup — editing details', () => {
  // Catches (R1-B2): a form left open for account A, submitted after account B signed in in another tab, writing A's name / guard code /
  // phone onto B (and auto-linking B as that employee). The form carries the id it was rendered for; a different session is refused first.
  it('a form rendered for another account is refused before anything is saved', async () => {
    const fd = form()
    fd.set('rendered_for', 'user-A')
    const res = await submitProfileSetup({}, fd)
    expect(res).toEqual({ error: 'You are signed in as a different account now. Please reload this page.' })
    expect(m.rpcCalls).toEqual([])
    expect(m.notifyAdmins).not.toHaveBeenCalled()
  })

  // Catches (R1-B1): a stale edit form (second tab) posting every old field and silently restoring a phone number a newer save corrected.
  it('a form rendered before a newer save is refused before anything is saved', async () => {
    m.own = { data: { status: 'pending', profile_form_submitted_at: '2026-11-02T00:00:00Z' }, error: null }
    const res = await submitProfileSetup({}, form('2026-11-01T00:00:00Z'))
    expect(res).toEqual({ error: 'Your details changed since this page loaded. Please reload the page and check them.' })
    expect(m.rpcCalls).toEqual([])
    expect(m.notifyAdmins).not.toHaveBeenCalled()
  })

  // Catches (R2-B1): two overlapping saves both passing the app-level stamp check; the database compares under the row lock and answers
  // details_changed, which must reach the user as the fixed reload text (never the raw message), with no link attempt and no admin notice.
  it('the save is sent the stamp the form posted, and a details_changed answer shows the fixed reload text', async () => {
    m.own = { data: { status: 'pending', profile_form_submitted_at: '2026-11-01T00:00:00Z' }, error: null }
    m.saveResult = { data: null, error: { message: 'details_changed', code: 'P0001' } }
    const res = await submitProfileSetup({}, form('2026-11-01T00:00:00Z'))
    expect(res).toEqual({ error: 'Your details changed since this page loaded. Please reload the page and check them.' })
    expect(m.rpcArgs.find((c) => c.fn === 'submit_profile_setup')?.args?.p_expected_stamp).toBe('2026-11-01T00:00:00Z')
    expect(m.rpcCalls).toEqual(['submit_profile_setup'])
    expect(m.notifyAdmins).not.toHaveBeenCalled()
  })

  // Catches (R1-S1): forwarding null or the pre-read stamp instead of the stamp this save returned; every submission would then answer
  // stale_details and land on /pending with no link and no admin notice.
  it('link_profile_for_setup receives the stamp the save returned, not the stored one', async () => {
    m.own = { data: { status: 'pending', profile_form_submitted_at: '2026-11-01T00:00:00Z' }, error: null }
    m.savedStamp = '2026-11-28T09:30:00Z'
    m.linkResult = { data: { outcome: 'no_match', employee_id: null }, error: null }
    await expect(submitProfileSetup({}, form('2026-11-01T00:00:00Z'))).rejects.toThrow('REDIRECT:/pending')
    const link = m.rpcArgs.find((c) => c.fn === 'link_profile_for_setup')
    expect(link?.args).toEqual({ p_expected_stamp: '2026-11-28T09:30:00Z', p_audit: { ip: '203.0.113.9', user_agent: 'vitest-agent' } })
  })

  // Catches: a request that lost the race to a later correction sending a second, stale admin notice (the later request sends its own).
  it('stale_details lands on /pending with no admin notice', async () => {
    m.linkResult = { data: { outcome: 'stale_details', employee_id: null }, error: null }
    await expect(submitProfileSetup({}, form())).rejects.toThrow('REDIRECT:/pending')
    expect(m.notifyAdmins).not.toHaveBeenCalled()
  })

  // Catches: a deactivated (offboarded) login rewriting its self-reported name / guard code through a hand-built request.
  it('an inactive login writes nothing and lands on /pending', async () => {
    m.own = { data: { status: 'inactive', profile_form_submitted_at: '2026-11-01T00:00:00Z' }, error: null }
    await expect(submitProfileSetup({}, form())).rejects.toThrow('REDIRECT:/pending')
    expect(m.rpcCalls).toEqual([])
    expect(m.notifyAdmins).not.toHaveBeenCalled()
  })

  // Catches: admins never learning that a waiting sign-up changed its claim (the first notice is already read and acted on).
  it('a resubmission by an already-submitted pending login sends the "details updated" notice', async () => {
    m.own = { data: { status: 'pending', profile_form_submitted_at: '2026-11-01T00:00:00Z' }, error: null }
    m.linkResult = { data: { outcome: 'no_match', employee_id: null }, error: null }
    await expect(submitProfileSetup({}, form('2026-11-01T00:00:00Z'))).rejects.toThrow('REDIRECT:/pending')
    expect(m.rpcCalls).toEqual(['submit_profile_setup', 'link_profile_for_setup'])
    const arg = m.notifyAdmins.mock.calls[0][0] as { type: string; title: string; payload: { edited?: boolean } }
    expect(arg.type).toBe('account_link_pending')
    expect(arg.title).toBe('Sign-up details updated: Dela Cruz, Juan')
    expect(arg.payload.edited).toBe(true)
  })

  it('a first submission keeps the original notice (no edited flag)', async () => {
    m.linkResult = { data: { outcome: 'no_match', employee_id: null }, error: null }
    await expect(submitProfileSetup({}, form())).rejects.toThrow('REDIRECT:/pending')
    const arg = m.notifyAdmins.mock.calls[0][0] as { title: string; payload: { edited?: boolean } }
    expect(arg.title).toBe('Account link pending: Dela Cruz, Juan')
    expect(arg.payload.edited).toBeUndefined()
  })
})

describe('submitProfileSetup — head-office staff (no guard code)', () => {
  function officeForm(renderedStamp = ''): FormData {
    const fd = form(renderedStamp)
    fd.set('office_staff', '1')
    fd.delete('guard_code_input')
    return fd
  }

  // Catches: the old "guard code is required" rule keeping head-office staff out of the form, or the link RPC running on a save that has no
  // code (a stale_details answer would then end the action silently, with no notice telling an admin to grant access).
  it('saves with p_office_staff true, skips the link RPC, and sends ONE medium notice that names no guard code', async () => {
    await expect(submitProfileSetup({}, officeForm())).rejects.toThrow('REDIRECT:/pending')
    expect(m.rpcCalls).toEqual(['submit_profile_setup'])
    const args = m.rpcArgs[0].args as Record<string, unknown>
    expect(args.p_office_staff).toBe(true)
    expect(args.p_guard_code).toBe('')
    expect(args.p_first_name).toBe('Juan')
    expect(m.notifyAdmins).toHaveBeenCalledTimes(1)
    const arg = m.notifyAdmins.mock.calls[0][0] as { type: string; priority: string; title: string; body: string; payload: Record<string, unknown> }
    expect(arg.type).toBe('account_link_pending')
    expect(arg.priority).toBe('medium')
    expect(arg.title).toBe('Office staff sign-up — grant admin access: Dela Cruz, Juan')
    expect(arg.body).toContain('grant admin access in Manage Users')
    // Catches: the grant-admin notice giving admins no way to tell an impostor typing a staff member's name from the staff member.
    expect(arg.body).toContain('Signed in as juan@example.invalid')
    expect(arg.payload.reason).toBe('office_staff')
    expect(arg.payload.profile_id).toBe('user-1')
    expect(arg.payload).not.toHaveProperty('guard_code')
    expect(m.afterWork).toHaveLength(1)
  })

  // Catches (#3351 R1-B1): a stranger's password sign-up on a staff member's address (the login the link refuses as self_signup) claiming office staff
  // and getting the ordinary "grant admin access" recommendation, because the office path skips the link step that carries the check.
  it('a self sign-up login gets the unsafe-login notice, never the grant recommendation', async () => {
    m.selfSignup = { data: true, error: null }
    await expect(submitProfileSetup({}, officeForm())).rejects.toThrow('REDIRECT:/pending')
    expect(m.notifyAdmins).toHaveBeenCalledTimes(1)
    const arg = m.notifyAdmins.mock.calls[0][0] as { priority: string; title: string; body: string; payload: { reason: string } }
    expect(arg.priority).toBe('high')
    expect(arg.title).toContain("can't be linked safely")
    expect(arg.body).toContain('Do not grant admin access')
    expect(arg.body).toContain('Delete account')
    expect(arg.body).toContain('Signed in as juan@example.invalid')
    expect(arg.body).not.toContain('If that is right, grant admin access')
    expect(arg.payload.reason).toBe('self_signup')
  })

  // Catches (#3361 R1-B3): the marker asked BY EMAIL with the address read earlier by getUser(); an Auth email change in between answers false (an
  // address no Auth row holds) and the admins get the ordinary "grant admin access" notice for a marker login. It must ask by user id.
  it('asks the self sign-up marker by user id, never by email', async () => {
    await expect(submitProfileSetup({}, officeForm())).rejects.toThrow('REDIRECT:/pending')
    expect(m.markerCalls).toEqual([{ fn: 'auth_login_is_self_signup_by_id', args: { p_uid: 'user-1' } }])
  })

  // Catches (#3351 R2-B3): a failed check telling admins as fact that a legitimate office sign-up was "not created by the app" and to delete it for good.
  it('a failed check still withholds the grant recommendation, but says it could not be verified and gives no delete advice', async () => {
    m.selfSignup = { data: null, error: { message: 'boom' } }
    await expect(submitProfileSetup({}, officeForm())).rejects.toThrow('REDIRECT:/pending')
    const arg = m.notifyAdmins.mock.calls[0][0] as { title: string; body: string; payload: { reason: string } }
    // Catches (#3351 R3-B4): the failed lookup stored as a positive 'self_signup' finding in the payload and the facts.
    expect(arg.payload.reason).toBe('unverified')
    expect(m.factsToPayload).toHaveBeenCalledWith(expect.objectContaining({ reason: 'unverified' }))
    expect(arg.title).toContain('could not be verified')
    expect(arg.body).toContain('Do not grant admin access')
    expect(arg.body).not.toContain('Delete account')
    expect(arg.body).not.toContain('was not created')
    expect(arg.body).toContain('Signed in as juan@example.invalid')
    expect(arg.body).not.toContain('If that is right, grant admin access')
  })

  // Catches (#3351 R1-B5): a pending office sign-up reopening Edit my details and saving again and again, each save sending admins another inbox row
  // and email (the office path returned before every limiter).
  it('the first office notice per login goes out; a further save in the hour sends none', async () => {
    await expect(submitProfileSetup({}, officeForm())).rejects.toThrow('REDIRECT:/pending')
    expect(m.checkRateLimit).toHaveBeenCalledWith({ key: 'profile_office_notice:user-1', limit: 1, windowSeconds: 3600 })
    expect(m.notifyAdmins).toHaveBeenCalledTimes(1)
    m.notifyAdmins.mockClear()
    m.checkRateLimit.mockResolvedValue({ allowed: false, retryAfter: 1800, limit: 1 })
    await expect(submitProfileSetup({}, officeForm())).rejects.toThrow('REDIRECT:/pending')
    expect(m.notifyAdmins).not.toHaveBeenCalled()
  })

  // Catches: an office sign-up with no name or contact being saved (the database refuses it too, but the person must see the fixed sentence).
  it('still requires first name, last name and contact number, and saves nothing without them', async () => {
    const fd = officeForm()
    fd.set('contact_number', '  ')
    await expect(submitProfileSetup({}, fd)).resolves.toEqual({ error: 'First name, last name, and contact number are required.' })
    expect(m.rpcCalls).toEqual([])
    expect(m.notifyAdmins).not.toHaveBeenCalled()
  })

  // Catches: a guard sign-up sending p_office_staff (even false): between a deploy and the migration being applied the 8-argument function does
  // not exist, so every guard sign-up would fail with "function not found".
  it('a guard sign-up does NOT send p_office_staff and still needs its code', async () => {
    m.linkResult = { data: { outcome: 'no_match', employee_id: null }, error: null }
    await expect(submitProfileSetup({}, form())).rejects.toThrow('REDIRECT:/pending')
    expect(m.rpcArgs[0].args).not.toHaveProperty('p_office_staff')
    const noCode = form()
    noCode.set('guard_code_input', ' ')
    await expect(submitProfileSetup({}, noCode)).resolves.toEqual({ error: 'Guard code, first name, last name, and contact number are required.' })
  })

  // Catches: an edit by office staff announcing itself as a first sign-up (admins read "new" and re-triage).
  it('an edit by an already-submitted office sign-up says "updated"', async () => {
    m.own = { data: { status: 'pending', profile_form_submitted_at: '2026-11-01T00:00:00Z' }, error: null }
    await expect(submitProfileSetup({}, officeForm('2026-11-01T00:00:00Z'))).rejects.toThrow('REDIRECT:/pending')
    const arg = m.notifyAdmins.mock.calls[0][0] as { title: string; payload: { edited?: boolean } }
    expect(arg.title).toBe('Office staff sign-up updated — grant admin access: Dela Cruz, Juan')
    expect(arg.payload.edited).toBe(true)
  })

  // Catches: announcing a sign-up that was never written (the login stopped being pending between the read and the save).
  it('a save that wrote nothing (no stamp back) sends no notice', async () => {
    m.savedStamp = null
    await expect(submitProfileSetup({}, officeForm())).rejects.toThrow('REDIRECT:/pending')
    expect(m.notifyAdmins).not.toHaveBeenCalled()
  })
})
