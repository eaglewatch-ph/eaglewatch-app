// Setup for the `node` Vitest project (every *.test.ts). Deliberately WITHOUT
// @testing-library/jest-dom — see vitest.config.ts for the measurement behind
// that. Only the ResizeObserver shim is shared with vitest.setup.ts, for the
// jsdom-docblock *.test.ts files that render overflow-aware components.
// The network guard comes first so nothing in a test file or its imports can reach the network before it is armed.
import './vitest.no-network'

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
}
