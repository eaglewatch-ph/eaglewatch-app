import { describe, it, expect } from 'vitest'
import {
  FLAG_SUPERVISOR_TITLE,
  buildFlagSupervisorBody,
} from '@/lib/movements/flag-notify-content'

describe('buildFlagSupervisorBody', () => {
  it('renders actor, movement label, guard name + code, and the reason', () => {
    expect(buildFlagSupervisorBody({
      actorName: 'Jane Admin',
      guardName: 'Juan Dela Cruz',
      guardCode: 'EW-1234',
      movementLabel: 'Sick Leave',
      reason: 'Missing medical certificate',
    })).toBe(
      'Jane Admin flagged the Sick Leave movement you filed for Juan Dela Cruz (EW-1234). Reason: Missing medical certificate',
    )
  })

  it('falls back per-field when actor / guard name / code are missing', () => {
    expect(buildFlagSupervisorBody({
      actorName: null,
      guardName: null,
      guardCode: null,
      movementLabel: 'Vacation Leave',
      reason: 'Wrong dates',
    })).toBe(
      'An admin flagged the Vacation Leave movement you filed for (unnamed guard). Reason: Wrong dates',
    )
  })

  it('renders "Review needed." when there is no reason', () => {
    expect(buildFlagSupervisorBody({
      actorName: 'Jane Admin',
      guardName: 'Juan Dela Cruz',
      guardCode: 'EW-1234',
      movementLabel: 'Sick Leave',
      reason: null,
    })).toBe(
      'Jane Admin flagged the Sick Leave movement you filed for Juan Dela Cruz (EW-1234). Review needed.',
    )
  })

  it('exports a stable title', () => {
    expect(FLAG_SUPERVISOR_TITLE).toBe('⚠ Movement you filed was flagged')
  })
})
