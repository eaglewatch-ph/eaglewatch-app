// lib/dar/readiness.test.ts
import { describe, it, expect } from 'vitest'
import { computeDarReadiness, type ReadinessPerson } from './readiness'

const withLogin = (over: Partial<ReadinessPerson> = {}): ReadinessPerson =>
  ({ status: 'on_duty', user_id: 'u1', linked_user_ids: null, ...over })
const noLogin = (over: Partial<ReadinessPerson> = {}): ReadinessPerson =>
  ({ status: 'on_duty', user_id: null, linked_user_ids: null, ...over })

describe('computeDarReadiness', () => {
  it('is ready when there are posts, someone who can open, and duty windows', () => {
    const r = computeDarReadiness({
      activePosts: 8, supervisors: [withLogin(), withLogin()], coverers: [], hasDutyWindows: true,
    })
    expect(r).toEqual({
      activePosts: 8, assigned: 2, canOpen: 2, coverageCanOpen: 0,
      state: 'ready', missingDutyWindows: false, hasSubmittedProposal: false,
    })
  })

  it('counts a linked_user_ids-only login as able to open', () => {
    const r = computeDarReadiness({
      activePosts: 3, supervisors: [noLogin({ linked_user_ids: ['u9'] })], coverers: [], hasDutyWindows: true,
    })
    expect(r.canOpen).toBe(1)
    expect(r.state).toBe('ready')
  })

  it('does not count an empty linked_user_ids array', () => {
    const r = computeDarReadiness({
      activePosts: 3, supervisors: [noLogin({ linked_user_ids: [] })], coverers: [], hasDutyWindows: true,
    })
    expect(r.assigned).toBe(1)
    expect(r.canOpen).toBe(0)
    expect(r.state).toBe('no_access')
  })

  it('does not count a permanent-out supervisor, even with a login', () => {
    const r = computeDarReadiness({
      activePosts: 3, supervisors: [withLogin({ status: 'resigned' })], coverers: [], hasDutyWindows: true,
    })
    expect(r.assigned).toBe(0)
    expect(r.canOpen).toBe(0)
    expect(r.state).toBe('no_access')
  })

  it('an active coverer keeps the site openable when no assigned supervisor can', () => {
    const r = computeDarReadiness({
      activePosts: 5, supervisors: [noLogin()], coverers: [withLogin()], hasDutyWindows: true,
    })
    expect(r.canOpen).toBe(0)
    expect(r.coverageCanOpen).toBe(1)
    expect(r.state).toBe('ready')
  })

  it('no_posts outranks no_access', () => {
    const r = computeDarReadiness({
      activePosts: 0, supervisors: [], coverers: [], hasDutyWindows: true,
    })
    expect(r.state).toBe('no_posts')
  })

  it('missing duty windows is not_ready, not ready', () => {
    const r = computeDarReadiness({
      activePosts: 8, supervisors: [withLogin()], coverers: [], hasDutyWindows: false,
    })
    expect(r.state).toBe('not_ready')
    expect(r.missingDutyWindows).toBe(true)
  })

  it('outranks no_posts with a submitted proposal', () => {
    const r = computeDarReadiness({
      activePosts: 0, supervisors: [], coverers: [], hasDutyWindows: true,
      hasSubmittedProposal: true,
    })
    expect(r.state).toBe('awaiting_approval')
    expect(r.hasSubmittedProposal).toBe(true)
  })

  it('a draft does not change readiness', () => {
    // A draft proposal never sets hasSubmittedProposal — the loader only
    // flags rows that are status='submitted' AND template_name IS NULL.
    const r = computeDarReadiness({
      activePosts: 0, supervisors: [], coverers: [], hasDutyWindows: true,
      hasSubmittedProposal: false,
    })
    expect(r.state).toBe('no_posts')
    expect(r.hasSubmittedProposal).toBe(false)
  })

  it('outranks no_access too — a submitted proposal means the ball is in the admin\'s court even if nobody assigned can currently sign in', () => {
    const r = computeDarReadiness({
      activePosts: 0, supervisors: [noLogin()], coverers: [], hasDutyWindows: true,
      hasSubmittedProposal: true,
    })
    expect(r.canOpen).toBe(0)
    expect(r.coverageCanOpen).toBe(0)
    expect(r.state).toBe('awaiting_approval')
  })

  it('defaults hasSubmittedProposal to false when the caller omits it (backward compat)', () => {
    const r = computeDarReadiness({
      activePosts: 8, supervisors: [withLogin()], coverers: [], hasDutyWindows: true,
    })
    expect(r.hasSubmittedProposal).toBe(false)
    expect(r.state).toBe('ready')
  })
})
