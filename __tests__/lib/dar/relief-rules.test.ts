import { describe, it, expect } from 'vitest';
import { classifyReliefLateness } from '@/lib/dar/relief-rules';

const EXPECTED = new Date('2026-05-20T19:00:00+08:00');
const BUFFER = 60;

describe('classifyReliefLateness', () => {
  it('on_time when within buffer before expected', () => {
    const arrived = new Date('2026-05-20T18:30:00+08:00');
    expect(classifyReliefLateness(arrived, EXPECTED, BUFFER))
      .toEqual({ tier: 'on_time', minutes: 0 });
  });
  it('on_time when within buffer past expected', () => {
    const arrived = new Date('2026-05-20T19:30:00+08:00');
    expect(classifyReliefLateness(arrived, EXPECTED, BUFFER))
      .toEqual({ tier: 'on_time', minutes: 30 });
  });
  it('slightly_late when 0–30m past buffer-end', () => {
    const arrived = new Date('2026-05-20T20:15:00+08:00');
    expect(classifyReliefLateness(arrived, EXPECTED, BUFFER))
      .toEqual({ tier: 'slightly_late', minutes: 75 });
  });
  it('severely_late when 30+m past buffer-end', () => {
    const arrived = new Date('2026-05-20T20:45:00+08:00');
    expect(classifyReliefLateness(arrived, EXPECTED, BUFFER))
      .toEqual({ tier: 'severely_late', minutes: 105 });
  });
});
