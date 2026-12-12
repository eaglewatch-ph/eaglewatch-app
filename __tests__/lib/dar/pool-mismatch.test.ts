// __tests__/lib/dar/pool-mismatch.test.ts
import { describe, it, expect } from 'vitest';
import { classifyMismatch } from '@/lib/dar/pool-mismatch';

describe('classifyMismatch', () => {
  it('returns "match" when permanent equals authorized + no temporary needed', () => {
    expect(classifyMismatch({ permanent: 4, temporary: 0, idofPermanent: 4, idofTotal: 4 }))
      .toBe('match');
  });

  it('returns "match" when permanent + temporary equal authorized total', () => {
    expect(classifyMismatch({ permanent: 3, temporary: 2, idofPermanent: 3, idofTotal: 5 }))
      .toBe('match');
  });

  it('returns "overshoot" when permanent exceeds idofPermanent', () => {
    expect(classifyMismatch({ permanent: 5, temporary: 0, idofPermanent: 4, idofTotal: 4 }))
      .toBe('overshoot');
  });

  it('returns "shortfall" when rendered total < idofTotal', () => {
    expect(classifyMismatch({ permanent: 3, temporary: 1, idofPermanent: 3, idofTotal: 5 }))
      .toBe('shortfall');
  });

  it('returns "match" when all zeros (closed shift)', () => {
    expect(classifyMismatch({ permanent: 0, temporary: 0, idofPermanent: 0, idofTotal: 0 }))
      .toBe('match');
  });

  it('returns "overshoot" when permanent > 0 but idofPermanent = 0', () => {
    expect(classifyMismatch({ permanent: 1, temporary: 0, idofPermanent: 0, idofTotal: 0 }))
      .toBe('overshoot');
  });

  it('returns "overshoot" when overshoot AND shortfall both trigger (priority test)', () => {
    // permanent=5 > idofPermanent=4 → overshoot triggers
    // rendered=5 < idofTotal=8       → shortfall would also trigger
    // Overshoot must win — load-bearing for submitDAR's Type A block.
    expect(classifyMismatch({ permanent: 5, temporary: 0, idofPermanent: 4, idofTotal: 8 }))
      .toBe('overshoot');
  });

  it('returns "shortfall" when temporary helps but does not close the gap', () => {
    // permanent=2 < idofPermanent=3, temporary=1 augments but rendered=3 < idofTotal=5
    expect(classifyMismatch({ permanent: 2, temporary: 1, idofPermanent: 3, idofTotal: 5 }))
      .toBe('shortfall');
  });

  it('returns "match" when temporary fully covers a permanent gap', () => {
    // permanent=2 < idofPermanent=3, but rendered=2+3=5 == idofTotal=5
    // Totals satisfied — match even though permanents are short.
    expect(classifyMismatch({ permanent: 2, temporary: 3, idofPermanent: 3, idofTotal: 5 }))
      .toBe('match');
  });
});
