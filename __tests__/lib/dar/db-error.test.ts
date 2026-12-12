import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { darWriteErrorMessage } from '@/lib/dar/db-error';

describe('darWriteErrorMessage', () => {
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); });

  // The exact error a supervisor at Inoza Tower was shown on 2026-09-11 when
  // the schedule pre-fill reached the timestamptz column.
  it('never returns the raw Postgres text for 22007', () => {
    const msg = darWriteErrorMessage(
      { code: '22007', message: 'invalid input syntax for type timestamp with time zone: "07:00"' },
      'test',
    );
    expect(msg).not.toMatch(/invalid input syntax/i);
    expect(msg).not.toMatch(/timestamp with time zone/i);
    expect(msg).toMatch(/time/i);
  });

  it('maps the SQLSTATEs the DAR write paths can actually hit', () => {
    for (const code of ['22007', '22P02', '23502', '23503', '23505', '23514', '42501', '40001', '57014']) {
      const msg = darWriteErrorMessage({ code, message: 'raw detail' }, 'test');
      expect(msg).not.toContain('raw detail');
      expect(msg.length).toBeGreaterThan(20);
    }
  });

  it('falls back to a generic sentence for an unmapped code, without the raw text', () => {
    const msg = darWriteErrorMessage({ code: '99999', message: 'some internal detail' }, 'test');
    expect(msg).not.toContain('some internal detail');
    expect(msg).toMatch(/try again/i);
  });

  // supabase-js resolves a network failure as { error, status: 0 } rather than
  // throwing, so "nothing was saved" is the honest thing to say.
  it('names a network failure as a network failure', () => {
    const msg = darWriteErrorMessage(
      { code: '', message: 'TypeError: fetch failed', status: 0 } as never,
      'test',
    );
    expect(msg).toMatch(/signal|reach the server/i);
    expect(msg).not.toContain('TypeError');
  });

  it('handles a null error without throwing', () => {
    expect(darWriteErrorMessage(null, 'test')).toMatch(/try again/i);
  });

  it('logs the raw error so it stays recoverable server-side', () => {
    darWriteErrorMessage({ code: '22007', message: 'raw' }, 'ctx');
    expect(console.error).toHaveBeenCalled();
  });
});
