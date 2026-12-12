// Shared sonner mock for component tests. Wire it with:
//   vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
// and import the spies where you assert: import { toast } from '@/__tests__/helpers/sonner-mock'
import { vi } from 'vitest'

export const toast = {
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
  message: vi.fn(),
  dismiss: vi.fn(), // useSafeRefresh / noteServerReached dismiss their connection-lost toast by id
}

export const sonnerMock = {
  toast: {
    success: (...a: unknown[]) => toast.success(...a),
    error: (...a: unknown[]) => toast.error(...a),
    info: (...a: unknown[]) => toast.info(...a),
    warning: (...a: unknown[]) => toast.warning(...a),
    message: (...a: unknown[]) => toast.message(...a),
    dismiss: (...a: unknown[]) => toast.dismiss(...a),
  },
}
